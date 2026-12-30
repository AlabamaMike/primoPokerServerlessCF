import { z } from 'zod';
import { failure, success } from './cases';

export type InboxEnv = { DB: D1Database; LOBBY_COORDINATOR: DurableObjectNamespace };
const categories = z
  .object({
    progression: z.boolean().optional(),
    social: z.boolean(),
    presence: z.boolean(),
    tables: z.boolean(),
    tournaments: z.boolean(),
    support: z.boolean(),
    announcements: z.boolean(),
  })
  .strict();
const defaults = {
  progression: true,
  social: true,
  presence: true,
  tables: true,
  tournaments: true,
  support: true,
  announcements: true,
};
const integer = z.number().int().safe().positive();
const uuid = z.string().uuid();
const tableId = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const invalid = () => failure(400, 'Invalid notification request', 'INVALID_INPUT');
const block = `NOT EXISTS (SELECT 1 FROM block_list WHERE (blocker_id=i.player AND blocked_id=i.actor) OR (blocked_id=i.player AND blocker_id=i.actor))
 AND (i.kind NOT GLOB 'club_*' OR NOT EXISTS(
   SELECT 1 FROM poker_clubs c WHERE c.id=i.ref AND c.status='archived'))`;

export function lobby(env: InboxEnv) {
  const ns = env.LOBBY_COORDINATOR;
  return ns.get(ns.idFromName('main-lobby'));
}
export async function count(db: D1Database, outcome: string, n = 1) {
  if (!n) return;
  await db
    .prepare(
      'INSERT INTO inbox_meter VALUES(?,?,?) ON CONFLICT(hour,outcome) DO UPDATE SET volume=volume+excluded.volume'
    )
    .bind(Math.floor(Date.now() / 3600000), outcome, n)
    .run()
    .catch(() => console.warn('Inbox telemetry unavailable'));
}
export async function inboxPage(
  db: D1Database,
  player: string,
  limit = 20,
  before = Number.MAX_SAFE_INTEGER
) {
  const [page, total] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT i.id,i.kind,i.actor actorId,p.username,i.ref,i.detail,i.created createdAt,i.seen readAt
 FROM player_inbox i LEFT JOIN players p ON p.id=i.actor
 WHERE i.player=? AND i.id<? AND ${block} ORDER BY i.id DESC LIMIT ?`
      )
      .bind(player, before, limit + 1),
    db
      .prepare(
        `SELECT count(*) n FROM player_inbox i WHERE i.player=? AND i.seen IS NULL AND ${block}`
      )
      .bind(player),
  ]);
  const rows = page!.results;
  const items = rows
    .slice(0, limit)
    .map(r => ({ ...r, detail: r.detail ? JSON.parse(String(r.detail)) : null }));
  return {
    items,
    unread: total!.results[0]!.n,
    nextBefore: rows.length > limit ? rows[limit - 1]!.id : null,
  };
}
export async function fanout(
  env: InboxEnv,
  players: string[] | null,
  force = false,
  change?: Record<string, unknown>
) {
  try {
    const res = await lobby(env).fetch('https://internal/inbox/push', {
      method: 'POST',
      body: JSON.stringify({ players, force, change }),
    });
    if (!res.ok) throw Error('Push unavailable');
  } catch {
    await count(env.DB, 'push_failed');
  }
}
export type EventKind =
  | 'support'
  | 'security'
  | 'tournament'
  | 'tournament_result'
  | 'seat_available';
export async function enqueue(
  db: D1Database,
  player: string,
  kind: EventKind,
  event: string,
  ref: string | null,
  detail?: { place: number; prize: number }
) {
  const group = {
    support: 'support',
    security: 'security',
    tournament: 'tournaments',
    tournament_result: 'tournaments',
    seat_available: 'tables',
  }[kind];
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO player_inbox(player,kind,event,ref,detail,created)
 SELECT ?,?,?,?,?,? WHERE coalesce((SELECT json_extract(settings,?) FROM inbox_settings WHERE player=?),1)`
    )
    .bind(
      player,
      kind,
      event,
      ref,
      detail ? JSON.stringify(detail) : null,
      Date.now(),
      '$.' + group,
      player
    )
    .run();
  return !!r.meta.changes;
}
export async function signal(
  env: InboxEnv,
  player: string,
  kind: EventKind,
  event: string,
  ref: string | null
) {
  if (await enqueue(env.DB, player, kind, event, ref))
    await fanout(env, [player], kind === 'security');
}

async function limitWrites(db: D1Database, player: string) {
  const window = Math.floor(Date.now() / 60000);
  const r = await db
    .prepare(
      `INSERT INTO inbox_limits VALUES(?,?,1) ON CONFLICT(player) DO UPDATE SET
 attempts=CASE WHEN window=excluded.window THEN attempts+1 ELSE 1 END,window=excluded.window
 WHERE window<>excluded.window OR attempts<30`
    )
    .bind(player, window)
    .run();
  return !!r.meta.changes;
}
export async function inboxRoute(
  req: Request,
  env: InboxEnv,
  player: string,
  ctx: ExecutionContext
) {
  const db = env.DB,
    url = new URL(req.url),
    path = url.pathname.slice('/api/notifications'.length);
  const post = req.method === 'POST';
  if (!post && req.method !== 'GET') return failure(405, 'Method not allowed');
  if (!post && path === '') {
    const limit = Number(url.searchParams.get('limit') ?? 20),
      before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
    if (!integer.max(50).safeParse(limit).success || !integer.safeParse(before).success)
      return invalid();
    return success(await inboxPage(db, player, limit, before));
  }
  if (!post && path === '/watch') {
    const response = await lobby(env).fetch('https://internal/inbox/watches', {
      method: 'POST',
      body: JSON.stringify({ player }),
    });
    return response.ok
      ? success(await response.json())
      : failure(503, 'Watches unavailable', 'WATCH_UNAVAILABLE');
  }
  if (post && !(await limitWrites(db, player))) {
    const r = failure(429, 'Too many notification updates', 'NOTIFICATION_RATE_LIMIT');
    r.headers.set('Retry-After', String(60 - (Math.floor(Date.now() / 1000) % 60)));
    return r;
  }
  const body = post ? await req.json().catch(() => null) : null;
  if (path === '/preferences') {
    if (!post) {
      const row = await db
        .prepare('SELECT settings,quiet_until FROM inbox_settings WHERE player=?')
        .bind(player)
        .first<{ settings: string; quiet_until: number }>();
      return success({
        inApp: row ? { ...defaults, ...JSON.parse(row.settings) } : defaults,
        quietUntil: row?.quiet_until ?? 0,
      });
    }
    const parsed = z
      .object({
        inApp: categories,
        quietUntil: z
          .number()
          .int()
          .min(0)
          .max(Date.now() + 30 * 86400000),
      })
      .strict()
      .safeParse(body);
    if (!parsed.success) return invalid();
    // A legacy settings form omits progression. Retain the player's choice.
    const settings = await db
      .prepare(
        `INSERT INTO inbox_settings VALUES(?,?,?)
      ON CONFLICT(player) DO UPDATE SET quiet_until=excluded.quiet_until,
      settings=CASE WHEN json_type(excluded.settings,'$.progression') IS NULL
        AND json_type(inbox_settings.settings,'$.progression')='false'
        THEN json_set(excluded.settings,'$.progression',json('false')) ELSE excluded.settings END
      RETURNING settings`
      )
      .bind(player, JSON.stringify(parsed.data.inApp), parsed.data.quietUntil)
      .first<{ settings: string }>();
    ctx.waitUntil(fanout(env, [player], false, { type: 'preferences_changed' }));
    return success({ ...parsed.data, inApp: { ...defaults, ...JSON.parse(settings!.settings) } });
  }
  if (post && path === '/read') {
    const input = z
      .union([
        z.object({ ids: z.array(integer).min(1).max(50) }).strict(),
        z.object({ through: integer }).strict(),
      ])
      .safeParse(body);
    if (!input.success) return invalid();
    const scope = 'ids' in input.data ? input.data.ids : null;
    const filter = scope ? 'id IN (' + scope.map(() => '?').join(',') + ')' : 'id<=?';
    const result = await db
      .prepare('UPDATE player_inbox SET seen=? WHERE player=? AND seen IS NULL AND ' + filter)
      .bind(
        Date.now(),
        player,
        ...('through' in input.data ? [input.data.through] : input.data.ids)
      )
      .run();
    if (result.meta.changes) ctx.waitUntil(fanout(env, [player], true));
    return success({ changed: result.meta.changes });
  }
  if (post && (path === '/invite' || path === '/watch')) {
    const input = (
      path === '/invite'
        ? z.object({ tableId, playerId: uuid }).strict()
        : z.object({ tableId, enabled: z.boolean() }).strict()
    ).safeParse(body);
    if (!input.success) return invalid();
    const data = input.data;
    const r = await lobby(env).fetch('https://internal/inbox/table', {
      method: 'POST',
      body: JSON.stringify({
        player,
        table: data.tableId,
        ...('enabled' in data ? { enabled: data.enabled } : {}),
      }),
    });
    if (!r.ok)
      return r.status === 409
        ? failure(409, 'Seat watch limit reached', 'WATCH_LIMIT')
        : r.status === 404
          ? failure(404, 'Table unavailable', 'TABLE_UNAVAILABLE')
          : failure(503, 'Table service unavailable', 'TABLE_SERVICE_UNAVAILABLE');
    if ('enabled' in data) return success(await r.json());
    const now = Date.now();
    const inserted = await db
      .prepare(
        `INSERT OR IGNORE INTO player_inbox(player,kind,event,actor,ref,created)
 SELECT ?1,'table_invite',?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM friend_relationships WHERE status='accepted'
 AND ((sender_id=?3 AND receiver_id=?1) OR (receiver_id=?3 AND sender_id=?1)))
 AND NOT EXISTS(SELECT 1 FROM block_list WHERE (blocker_id=?1 AND blocked_id=?3) OR (blocker_id=?3 AND blocked_id=?1))
 AND coalesce((SELECT json_extract(settings,'$.tables') FROM inbox_settings WHERE player=?1),1)
 AND NOT EXISTS(SELECT 1 FROM player_inbox WHERE player=?1 AND kind='table_invite' AND actor=?3 AND created>?5-60000)`
      )
      .bind(
        data.playerId,
        player + ':' + data.tableId + ':' + Math.floor(now / 300000),
        player,
        data.tableId,
        now
      )
      .run();
    if (!inserted.meta.changes) {
      if (data.playerId === player)
        return failure(409, 'Cannot invite yourself', 'SELF_INVITE', 'playerId');
      // Expose only the caller's own recent sends. Blocks and settings stay private.
      const prior = await db
        .prepare(
          `SELECT ref,created FROM player_inbox WHERE actor=? AND player=?
        AND kind='table_invite' AND created>=? ORDER BY (ref=? AND created>=?) DESC,created DESC LIMIT 1`
        )
        .bind(player, data.playerId, now - 300000, data.tableId, Math.floor(now / 300000) * 300000)
        .first<{ ref: string; created: number }>();
      if (prior) {
        const duplicate =
          prior.ref === data.tableId &&
          Math.floor(now / 300000) === Math.floor(prior.created / 300000);
        const end = Math.max(
          prior.created + 60000,
          duplicate ? (Math.floor(now / 300000) + 1) * 300000 : 0
        );
        if (end > now)
          return failure(
            409,
            prior.ref === data.tableId ? 'Invitation already sent' : 'Wait before inviting again',
            prior.ref === data.tableId ? 'DUPLICATE_INVITE' : 'INVITE_COOLDOWN',
            undefined,
            Math.ceil((end - now) / 1000)
          );
      }
      return failure(409, 'Invitation unavailable', 'INVITE_UNAVAILABLE');
    }
    ctx.waitUntil(fanout(env, [data.playerId]));
    return success({ sent: true });
  }
  return failure(404, 'Unknown notification route');
}
export const broadcastSchema = z
  .object({
    requestId: uuid,
    kind: z.enum(['announcement', 'service']),
    message: z.string().trim().min(3).max(400),
    playerId: uuid.optional(),
  })
  .strict();
export async function broadcast(
  env: InboxEnv,
  data: z.infer<typeof broadcastSchema>,
  actor: string
) {
  const { requestId, kind, message, playerId } = data;
  const now = Date.now();
  const [created, , items] = await env.DB.batch<{ queued: number }>([
    env.DB.prepare('INSERT OR IGNORE INTO inbox_announcements VALUES(?,?,?,?,?)').bind(
      requestId,
      now,
      kind,
      message,
      playerId ?? null
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO player_inbox(player,kind,event,detail,created)
 SELECT p.id,?1,?2,?3,?4 FROM players p LEFT JOIN inbox_settings s ON s.player=p.id
 WHERE changes()=1 AND (?5 IS NULL OR p.id=?5) AND coalesce(json_extract(s.settings,'$.announcements'),1)`
    ).bind(kind, requestId, JSON.stringify({ message }), now, playerId ?? null),
    env.DB.prepare('SELECT changes() queued'),
    env.DB.prepare(
      `INSERT OR IGNORE INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
 VALUES(?,?,?,'admin',?,?,'','{}','applied')`
    ).bind('notice:' + requestId, now, actor, kind, playerId ?? 'all'),
  ]);
  if (!created!.meta.changes) return failure(409, 'Announcement already submitted');
  await fanout(env, playerId ? [playerId] : null);
  return success({ queued: items!.results[0]!.queued });
}
