import { fanout, type InboxEnv } from './inbox';
import { SeasonSchema, TournamentTemplateSchema } from '@primo-poker/shared';
import { z } from 'zod';
import { success, failure } from './cases';
import { dates, rankings, score, ScheduleError } from './season-calendar';
import { runCalendar, leadTime, type LeagueEnv } from './league-scheduler';
import { rates } from './costs';

type Season = {
  id: string;
  league: string;
  name: string;
  template: string;
  rules: string;
  schedule: string;
  starts: number;
  ends: number;
  status: string;
  finalized: number | null;
  standings: string | null;
  created: number;
};
type Occurrence = {
  room: string;
  starts: number;
  summary: string | null;
  closed: number | null;
  attempts: number;
  error: string | null;
  checked: number | null;
};
const invalid = (field: string) =>
  failure(400, 'Invalid league settings', 'INVALID_LEAGUE_INPUT', field);
const missing = () => failure(404, 'Season unavailable', 'SEASON_NOT_FOUND');
const reasons = {
  TEMPLATE_MISSING: 'Select an existing template in this club.',
  NAME_TAKEN: 'Choose a different season name for this league.',
  OVERLAP: 'Dates overlap an active or paused season in this league.',
  SEASON_LIMIT: 'This club has 12 active or paused seasons. Finalize one first.',
  INVALID_TRANSITION: 'This action is unavailable in the current season state.',
  OPEN_GAMES: 'Close all open games before finalizing this season.',
  STATE_CHANGED: 'The season changed. Refresh before retrying.',
};
const conflict = (reason:keyof typeof reasons) =>
  Response.json({success:false,error:{code:'SEASON_CONFLICT',reason,message:reasons[reason]}},
    {status:409,headers:{'Cache-Control':'private, no-store'}});
const authorized = `EXISTS(SELECT 1 FROM poker_clubs c JOIN club_members m ON c.id=m.club
 WHERE c.id=? AND m.player=? AND c.status='active' AND m.state='active' AND m.role IN ('manager','owner'))`;

function describe(s: Season) {
  const { template, rules, schedule, standings, ...other } = s;
  return {
    ...other,
    templateId: template,
    scoring: JSON.parse(rules),
    schedule: JSON.parse(schedule),
    champion: standings ? (JSON.parse(standings)[0] ?? null) : null,
  };
}

async function calendar(db: D1Database, s: Season, staff = false) {
  const rows = await db
    .prepare(
      `SELECT e.room,e.starts,e.attempts,e.error,e.checked,r.summary,r.closed FROM league_events e
 LEFT JOIN club_rooms r ON r.room=e.room WHERE e.season=? ORDER BY e.starts`
    )
    .bind(s.id)
    .all<Occurrence>();
  const rules = JSON.parse(s.rules);
  return rows.results.map(e => {
    const game = JSON.parse(e.summary ?? '{}');
    const status =
      game.status ??
      (s.finalized
        ? 'cancelled'
        : e.closed || e.starts <= Date.now()
          ? 'missed'
          : s.status === 'paused'
            ? 'paused'
            : e.error
              ? 'retrying'
              : 'scheduled');
    const results = score(status === 'completed' && e.closed ? (game.finishes ?? []) : [], rules);
    const usage = staff
      ? {
          attempts: e.attempts,
          checked: e.checked,
          error: e.error,
          inputs: game.inputs ?? 0,
          saves: game.saves ?? 0,
          alarms: game.alarms ?? 0,
          socketMessages: game.socketMessages ?? 0,
          sampledObjectUsd:
            (((game.inputs ?? 0) - (game.socketMessages ?? 0) * 0.95) * rates.objectRequests[1] +
              (game.saves ?? 0) * rates.objectWrites[1]) /
            1e6,
        }
      : undefined;
    return {
      eventId: e.room,
      tournamentId: e.summary ? e.room : null,
      startsAt: e.starts,
      registrationClosesAt: e.starts,
      status,
      registrationPaused: !!game.paused,
      registered: game.registered ?? 0,
      results,
      usage,
    };
  });
}
async function detail(db: D1Database, s: Season) {
  const events = await calendar(db, s);
  const standings = s.standings ? JSON.parse(s.standings) : rankings(events.map(e => e.results));
  return { ...describe(s), standings, events };
}

// Roll up all seasons even when only the latest 25 are shown in detail.
export async function leagueTotals(db: D1Database, club: string) {
  const totals = await db
    .prepare(
      `SELECT s.league,count(DISTINCT s.id) seasons,
 count(r.summary) games, sum(e.attempts) attempts,
 sum(coalesce(json_extract(r.summary,'$.inputs'),0)) inputs,
 sum(coalesce(json_extract(r.summary,'$.socketMessages'),0)) messages,
 sum(coalesce(json_extract(r.summary,'$.saves'),0)) saves
 FROM club_seasons s JOIN league_events e ON e.season=s.id
 LEFT JOIN club_rooms r ON r.room=e.room WHERE s.club=? GROUP BY s.league ORDER BY s.league`
    )
    .bind(club)
    .all<{
      league: string;
      seasons: number;
      games: number;
      attempts: number;
      inputs: number;
      messages: number;
      saves: number;
    }>();
  return totals.results.map(row => ({
    ...row,
    sampledObjectUsd:
      ((row.inputs - row.messages * 0.95) * rates.objectRequests[1] +
        row.saves * rates.objectWrites[1]) /
      1e6,
  }));
}

export async function leagueUsage(db: D1Database, club: string) {
  const rows = await db
    .prepare(`SELECT * FROM club_seasons WHERE club=? ORDER BY created DESC LIMIT 25`)
    .bind(club)
    .all<Season>();
  const seasons = [];
  for (const row of rows.results) {
    const events = await calendar(db, row, true);
    seasons.push({
      id: row.id,
      league: row.league,
      name: row.name,
      status: row.status,
      entries: events.reduce((n, e) => n + e.registered, 0),
      participants: new Set(events.flatMap(e => e.results.map(f => f.playerId))).size,
      failures: events.filter(e => e.usage?.error || e.status === 'missed').length,
      completed: events.filter(e => e.status === 'completed').length,
      sampledObjectUsd: events.reduce((n, e) => n + e.usage!.sampledObjectUsd, 0),
      events: events
        .filter(e => e.usage?.attempts || e.tournamentId || e.status === 'missed')
        .map(({ eventId, startsAt, status, registered, usage }) => ({
          eventId,
          startsAt,
          status,
          registered,
          ...usage,
        })),
    });
  }
  return seasons;
}

export async function leagueRoute(
  env: LeagueEnv & InboxEnv,
  club: string,
  player: string,
  canManage: boolean,
  path: string[],
  post: boolean,
  input: unknown,
  url: URL
) {
  const db = env.DB,
    now = Date.now();
  const [section, key, action] = path;
  if (post && !canManage) return failure(403, 'Club owner or manager required', 'CLUB_FORBIDDEN');
  function audit(op: string, target: string) {
    return db
      .prepare(`INSERT INTO club_audit SELECT ?,?,?,?,?,? WHERE changes()=1`)
      .bind(crypto.randomUUID(), club, player, op, target, now);
  }
  if (section === 'templates' && path.length === 1) {
    if (!post) {
      const rows = await db
        .prepare(
          'SELECT id,settings,created FROM club_templates WHERE club=? ORDER BY created DESC,id'
        )
        .bind(club)
        .all<{ id: string; settings: string; created: number }>();
      return success({
        templates: rows.results.map(t => ({
          id: t.id,
          created: t.created,
          ...JSON.parse(t.settings),
        })),
        canManage,
      });
    }
    const parsed = TournamentTemplateSchema.safeParse(input);
    if (!parsed.success) return invalid(String(parsed.error.issues[0]?.path[0] ?? 'template'));
    const t = parsed.data,
      prizes = t.prizePercentages;
    if (t.bigBlind > t.buyIn) return invalid('bigBlind');
    if (t.minPlayers > t.maxPlayers || t.maxPlayers > 4 * t.seatsPerTable)
      return invalid('maxPlayers');
    if (
      prizes.length > t.minPlayers ||
      prizes.reduce((n, v) => n + v, 0) !== 100 ||
      prizes.some((v, i) => i > 0 && v > prizes[i - 1]!)
    )
      return invalid('prizePercentages');
    const id = crypto.randomUUID();
    const [write] = await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO club_templates
   SELECT ?,?,?,?,? WHERE ${authorized} AND (SELECT count(*) FROM club_templates WHERE club=?)<100`
        )
        .bind(id, club, t.name, JSON.stringify(t), now, club, player, club),
      audit('template_create', id),
    ]);
    return write?.meta.changes
      ? success({ id, ...t })
      : failure(409, 'Check template name and 100-template limit', 'TEMPLATE_CONFLICT');
  }
  if (section !== 'seasons' || path.length > 3) return missing();
  if (!key && !post) {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return invalid('offset');
    const rows = await db
      .prepare('SELECT * FROM club_seasons WHERE club=? ORDER BY created DESC,id LIMIT 51 OFFSET ?')
      .bind(club, offset)
      .all<Season>();
    return success({
      seasons: rows.results.slice(0, 50).map(describe),
      canManage,
      hasMore: rows.results.length > 50,
    });
  }
  if (!key) {
    const parsed = SeasonSchema.safeParse(input);
    if (!parsed.success) return invalid(parsed.error.issues[0]?.path.join('.') || 'season');
    const { league, name, templateId, scoring, schedule } = parsed.data;
    let plan;
    try {
      plan = dates(schedule,now);
    } catch (err) {
      return invalid(err instanceof ScheduleError ? err.field : 'schedule');
    }
    const first = plan.starts[0]!;
    const id = crypto.randomUUID();
    const games = plan.starts.map(starts => ({ room: crypto.randomUUID(), starts }));
    // Read the reason and guard the write in the same D1 transaction. Only
    // active and paused seasons reserve dates. Historical names stay unique.
    const gate = `SELECT CASE
      WHEN NOT ${authorized} THEN 'FORBIDDEN'
      WHEN NOT EXISTS(SELECT 1 FROM club_templates WHERE club=? AND id=?) THEN 'TEMPLATE_MISSING'
      WHEN EXISTS(SELECT 1 FROM club_seasons WHERE club=? AND league=? AND name=?) THEN 'NAME_TAKEN'
      WHEN EXISTS(SELECT 1 FROM club_seasons WHERE club=? AND league=?
        AND status IN ('active','paused') AND starts<=? AND ends>=?) THEN 'OVERLAP'
      WHEN (SELECT count(*) FROM club_seasons WHERE club=? AND status IN ('active','paused'))>=12 THEN 'SEASON_LIMIT'
      ELSE 'OK' END reason`;
    const args = [club,player,club,templateId,club,league,name,club,league,plan.ends,first,club];
    const [decision,insert] = await db.batch<{reason:keyof typeof reasons|'FORBIDDEN'|'OK'}>([
      db.prepare(gate).bind(...args),
      db.prepare(`INSERT INTO club_seasons(id,club,league,name,template,rules,schedule,starts,ends,created,status)
        SELECT ?,?,?,?,?,?,?,?,?,?,'active' WHERE (${gate})='OK'`)
        .bind(id,club,league,name,templateId,JSON.stringify(scoring),JSON.stringify(schedule),first,plan.ends,now,...args),
      audit('season_create', id),
      db
        .prepare(
          `INSERT INTO league_events(room,season,starts,due)
     SELECT json_extract(value,'$.room'),?,json_extract(value,'$.starts'),json_extract(value,'$.starts')-?
     FROM json_each(?) WHERE EXISTS(SELECT 1 FROM club_seasons WHERE id=?)`
        )
        .bind(id, leadTime, JSON.stringify(games), id),
    ]);
    const reason = decision!.results[0]!.reason;
    if(reason==='FORBIDDEN')return failure(403,'Club owner or manager required','CLUB_FORBIDDEN');
    if(reason!=='OK')return conflict(reason);
    if(!insert?.meta.changes)return conflict('STATE_CHANGED');
    await runCalendar(env, id);
    return success({ canManage, ...(await detail(db, (await read(id))!)) });
  }
  function read(id: string) {
    return db
      .prepare('SELECT * FROM club_seasons WHERE club=? AND id=?')
      .bind(club, id)
      .first<Season>();
  }
  if (!z.string().uuid().safeParse(key).success) return missing();
  const season = await read(key);
  if (!season) return missing();
  if (!post) {
    if (!action) return success({ canManage, ...(await detail(db, season)) });
    if (action === 'calendar') return success({ events: await calendar(db, season) });
    if (action === 'standings') {
      const { standings, champion } = await detail(db, season);
      return success({ standings, champion });
    }
    return missing();
  }
  if (!action || !z.object({}).strict().safeParse(input).success) return invalid('action');
  if (action === 'sync') {
    if (season.status !== 'active') return conflict('INVALID_TRANSITION');
    // Retry transient failures immediately after a host frees a room.
    await db
      .prepare('UPDATE league_events SET due=? WHERE season=? AND error IS NOT NULL AND due>?')
      .bind(now, key, now)
      .run();
    await runCalendar(env, key);
    return success({ canManage, ...(await detail(db, season)) });
  }
  const next =
    action === 'pause' && season.status === 'active'
      ? 'paused'
      : action === 'resume' && season.status === 'paused'
        ? 'active'
        : action === 'finalize' && ['paused', 'active'].includes(season.status)
          ? 'finalized'
          : action === 'archive' && season.status === 'finalized'
            ? 'archived'
            : null;
  if (!next) return conflict('INVALID_TRANSITION');
  const final = next === 'finalized';
  const snapshot = final ? await calendar(db, season) : [];
  const completed = snapshot.filter(e => e.status === 'completed').length;
  const standings = final ? JSON.stringify(rankings(snapshot.map(e => e.results))) : null;
  // Lock against newly opened games and a settlement racing the snapshot.
  const [updated, , , title] = await db.batch<{ player: string }>([
    db
      .prepare(
        `UPDATE club_seasons SET status=?,finalized=coalesce(finalized,?),standings=coalesce(standings,?)
    WHERE id=? AND status=? AND ${authorized} AND (?=0 OR (
    NOT EXISTS(SELECT 1 FROM league_events e JOIN club_rooms r ON r.room=e.room WHERE e.season=? AND r.closed IS NULL)
    AND (SELECT count(*) FROM league_events e JOIN club_rooms r ON r.room=e.room
      WHERE e.season=? AND json_extract(r.summary,'$.status')='completed')=?))`
      )
      .bind(
        next,
        final ? now : null,
        standings,
        key,
        season.status,
        club,
        player,
        Number(final),
        key,
        key,
        completed
      ),
    audit('season_' + action, key),
    db
      .prepare(
        `UPDATE league_events SET due=NULL WHERE season=? AND EXISTS(
    SELECT 1 FROM club_seasons WHERE id=? AND finalized IS NOT NULL)`
      )
      .bind(key, key),
    // Only the first title unlocks the badge, even after inbox expiry.
    ...(final
      ? [
          db
            .prepare(
              `INSERT OR IGNORE INTO player_inbox(player,kind,event,detail,created)
      SELECT champion,'progression','season-champion','{"badges":["season-champion"],"levelUp":false}',?
      FROM (SELECT json_extract(standings,'$[0].playerId') champion FROM club_seasons WHERE id=? AND finalized=?)
      WHERE champion IS NOT NULL AND (SELECT count(*) FROM club_seasons
       WHERE finalized IS NOT NULL AND json_extract(standings,'$[0].playerId')=champion)=1
       AND coalesce((SELECT json_extract(settings,'$.progression') FROM inbox_settings WHERE player=champion),1)
       RETURNING player`
            )
            .bind(now, key, now),
        ]
      : []),
  ]);
  if (!updated?.meta.changes) {
    const check=await db.prepare(`SELECT ${authorized} allowed, EXISTS(
      SELECT 1 FROM league_events e JOIN club_rooms r ON r.room=e.room
      WHERE e.season=? AND r.closed IS NULL) openGames`)
      .bind(club,player,key).first<{allowed:number;openGames:number}>();
    if(!check?.allowed)return failure(403,'Club owner or manager required','CLUB_FORBIDDEN');
    return conflict(final && check.openGames ? 'OPEN_GAMES' : 'STATE_CHANGED');
  }
  if (title?.results[0]) await fanout(env, [title.results[0].player]);
  if (next === 'active') await runCalendar(env, key);
  return success({ canManage, ...(await detail(db, (await read(key))!)) });
}
