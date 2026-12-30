import { z } from 'zod';
import { failure, success } from './cases';
import { fanout, lobby, type InboxEnv } from './inbox';
import { board, DAY, monday, period, type ActivityDay } from './engagement-store';

const settings = z
  .object({ weeklyGoalDays: z.number().int().min(1).max(7).nullable(), weeklyRecap: z.boolean() })
  .strict();
type Preference = { goal_days: number | null; next_recap: number | null };
type Summary = ReturnType<typeof period>;
const weekAt = (now: number) => monday(Math.floor(now / DAY));

async function activity(env: InboxEnv, players: string[], now: number, scheduled = false) {
  const response = await lobby(env).fetch('https://internal/engagement', {
    method: 'POST',
    body: JSON.stringify({ players, now, scheduled }),
  });
  if (response.status === 429) return null;
  if (!response.ok) throw Error('Activity unavailable');
  return response.json<ActivityDay[][]>();
}

// Recheck consent in the INSERT. Disabling progress alerts takes precedence,
// even if the player changed it while the directory was computing a summary.
function notice(db: D1Database, player: string, summary: Summary, now: number, due?: number) {
  const automatic = due !== undefined;
  return db
    .prepare(
      `INSERT OR IGNORE INTO player_inbox(player,kind,event,detail,created)
    SELECT ?1,'activity_recap',?2,?3,?4 WHERE ?6>0 AND
    coalesce((SELECT json_extract(settings,'$.progression') FROM inbox_settings WHERE player=?1),1)
    AND NOT EXISTS(SELECT 1 FROM account_restrictions WHERE player_id=?1 AND type='BAN' AND status='ACTIVE' AND (expires_at IS NULL OR expires_at>?4))
    AND (?5 IS NULL OR EXISTS(SELECT 1 FROM engagement_preferences WHERE player=?1 AND next_recap=?5))`
    )
    .bind(
      player,
      (automatic ? 'weekly:' : 'manual:') + weekAt(now),
      JSON.stringify({ ...summary, automatic }),
      now,
      due ?? null,
      summary.hands
    );
}

export async function engagementRoute(
  req: Request,
  env: InboxEnv,
  player: string,
  path: string,
  ctx: ExecutionContext
) {
  const update = path === 'engagement/preferences',
    save = path === 'engagement/recap';
  if (!update && !save && path !== 'engagement')
    return failure(404, 'Unknown engagement route', 'NOT_FOUND');
  if (req.method !== (update || save ? 'POST' : 'GET')) return failure(405, 'Method not allowed');
  const invalid = () =>
    failure(400, 'Check weekly goal, recap setting and request fields', 'INVALID_ENGAGEMENT_INPUT');
  if (new URL(req.url).search) return invalid();
  const body = update || save ? await req.json().catch(() => null) : null;
  const parsed = settings.safeParse(body);
  if ((update && !parsed.success) || (save && !z.object({}).strict().safeParse(body).success))
    return invalid();
  const now = Date.now(),
    db = env.DB;
  const rows = await activity(env, [player], now);
  if (!rows)
    return failure(
      429,
      'Slow down',
      'RATE_LIMIT_EXCEEDED',
      undefined,
      Math.ceil((60000 - (now % 60000)) / 1000)
    );
  const days = rows[0]!;
  if (save) {
    const end = Math.floor(now / DAY) + 1,
      summary = period(days, end - 7, end);
    const event = 'manual:' + weekAt(now);
    const [written, saved] = await db.batch<{ detail: string }>([
      notice(db, player, summary, now),
      db
        .prepare(
          "SELECT detail FROM player_inbox WHERE player=? AND kind='activity_recap' AND event=?"
        )
        .bind(player, event),
    ]);
    // Replay a saved snapshot even if the last hand aged out during this week.
    if (!saved!.results.length && !summary.hands)
      return failure(409, 'No completed hands in the last seven dates', 'NO_RECENT_ACTIVITY');
    if (!saved!.results.length)
      return failure(409, 'Progression notifications are disabled', 'RECAP_DISABLED');
    if (written!.meta.changes) ctx.waitUntil(fanout(env, [player]));
    return success(JSON.parse(saved!.results[0]!.detail));
  }
  const prefs =
    update && parsed.success
      ? await db
          .prepare(
            `INSERT INTO engagement_preferences(player,goal_days,next_recap) VALUES(?,?,?)
      ON CONFLICT(player) DO UPDATE SET goal_days=excluded.goal_days,
      next_recap=CASE WHEN excluded.next_recap IS NOT NULL THEN coalesce(next_recap,excluded.next_recap) END
      RETURNING goal_days,next_recap`
          )
          .bind(
            player,
            parsed.data.weeklyGoalDays,
            parsed.data.weeklyRecap ? (weekAt(now) + 7) * DAY : null
          )
          .first<Preference>()
      : await db
          .prepare('SELECT goal_days,next_recap FROM engagement_preferences WHERE player=?')
          .bind(player)
          .first<Preference>();
  const weeklyGoalDays = prefs?.goal_days ?? null,
    nextRecapAt = prefs?.next_recap ?? null;
  return success({
    ...board(days, now, weeklyGoalDays),
    preferences: { weeklyGoalDays, weeklyRecap: nextRecapAt !== null, nextRecapAt },
  });
}

// Bounded catch-up. Old missed weeks never produce a backlog of messages.
// Atomically advance the cursor with delivery, even for inactive or muted players.
export async function weeklyRecaps(env: InboxEnv, now = Date.now()) {
  const week = weekAt(now);
  const due = (
    await env.DB.prepare(
      `SELECT player,next_recap FROM engagement_preferences
    WHERE next_recap<=? ORDER BY next_recap,player LIMIT 25`
    )
      .bind(now)
      .all<{ player: string; next_recap: number }>()
  ).results;
  if (!due.length) return;
  const rows = await activity(
    env,
    due.map(d => d.player),
    now,
    true
  );
  if (!rows || rows.length !== due.length) throw Error('Incomplete activity batch');
  const statements: D1PreparedStatement[] = [],
    positions = new Map<number, string>();
  for (const [i, { player, next_recap }] of due.entries()) {
    const summary = period(rows[i]!, week - 7, week);
    if (summary.hands) {
      positions.set(statements.length, player);
      statements.push(notice(env.DB, player, summary, now, next_recap));
    }
    statements.push(
      env.DB.prepare(
        'UPDATE engagement_preferences SET next_recap=? WHERE player=? AND next_recap=?'
      ).bind((week + 7) * DAY, player, next_recap)
    );
  }
  const results = await env.DB.batch(statements);
  const recipients = Array.from(positions)
    .filter(([i]) => results[i]!.meta.changes)
    .map(([, id]) => id);
  if (recipients.length) await fanout(env, recipients);
}
