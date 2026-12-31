import { leagueRoute, leagueUsage, leagueTotals } from './leagues';
import { rates } from './costs';
import { z } from 'zod';
import { failure, success } from './cases';
import { fanout, lobby, type InboxEnv } from './inbox';

type Env = InboxEnv & { GAME_TABLES: DurableObjectNamespace };
type Club = {
  id: string;
  name: string;
  description: string;
  code: string;
  status: string;
  revision: number;
  created: number;
  role: string | null;
  state: string | null;
};
const uuid = z.string().uuid();
const profile = z
  .object({
    name: z.string().trim().min(3).max(50),
    description: z.string().trim().max(500).default(''),
  })
  .strict();
const message = z.string().trim().min(3).max(1000);
const invalid = () => failure(400, 'Invalid club request', 'INVALID_CLUB_INPUT');
const missing = () => failure(404, 'Club unavailable', 'CLUB_NOT_FOUND');
const denied = () => failure(403, 'Club permission required', 'CLUB_FORBIDDEN');
const stale = () =>
  failure(409, 'Club changed or action unavailable. Refresh the club.', 'CLUB_CONFLICT');
const manager = (role: string | null) => role === 'owner' || role === 'manager';
const moderator = (role: string | null) => manager(role) || role === 'moderator';
const blocked = `NOT EXISTS(SELECT 1 FROM block_list b WHERE (b.blocker_id=i.player AND b.blocked_id=?1)
 OR (b.blocked_id=i.player AND b.blocker_id=?1))`;

// The table remains the authority for funded seats. An immediate refresh
// disconnects removed viewers even when they send no more socket frames.
async function refreshRooms(env: Env, club: string) {
  const rooms = await env.DB.prepare('SELECT room FROM club_rooms WHERE club=?1 AND closed IS NULL UNION ALL SELECT id FROM community_games WHERE (home=?1 OR away=?1) AND state=\'open\'')
    .bind(club)
    .all<{ room: string }>();
  const ns = env.GAME_TABLES;
  const replies = await Promise.allSettled(
    rooms.results.map(({ room }) =>
      ns.get(ns.idFromName(room)).fetch('https://internal/club/refresh', { method: 'POST' })
    )
  );
  return replies.every(r => r.status === 'fulfilled' && r.value.ok);
}
async function directory(env: Env, id: string, players: string[]) {
  const result = await lobby(env).fetch('https://internal/club', {
    method: 'POST',
    body: JSON.stringify({ id, players }),
  });
  if (!result.ok) throw Error('Club directory unavailable');
  return result.json<{
    online: string[];
    leaderboard: Record<string, unknown>[];
    tournaments: Record<string, unknown>[];
    usage: Record<string, number>;
  }>();
}
async function view(env: Env, c: Club, staff = false) {
  const club = c.id;
  const members = (
    await env.DB.prepare(
      `SELECT m.player playerId,p.username,m.role,m.state,m.updated
 FROM club_members m JOIN players p ON p.id=m.player WHERE m.club=? ORDER BY m.updated,m.player`
    )
      .bind(club)
      .all<{ playerId: string; username: string; role: string; state: string }>()
  ).results;
  const active = members.filter(m => m.state === 'active');
  const rooms = (
    await env.DB.prepare(
      'SELECT room,summary FROM club_rooms WHERE club=? AND closed IS NULL ORDER BY created DESC'
    )
      .bind(club)
      .all<{ room: string; summary: string | null }>()
  ).results;
  const data = await directory(
    env,
    club,
    active.map(m => m.playerId)
  );
  const tables = rooms
    .flatMap(r => (r.summary ? [JSON.parse(r.summary)] : []))
    .filter(r => r.format !== 'tournament');
  const { code, id, name, description, status, revision, created, role, state } = c;
  const info = { id, name, description, status, revision, created, role, state };
  const online = new Set(data.online);
  const names = new Map(active.map(p => [p.playerId, p.username]));
  const history =
    staff || moderator(c.role)
      ? (
          await env.DB.prepare(
            'SELECT actor,action,target,created FROM club_audit WHERE club=? ORDER BY created DESC,rowid DESC LIMIT 100'
          )
            .bind(club)
            .all()
        ).results
      : undefined;
  const reports = staff
    ? (
        await env.DB.prepare(
          'SELECT * FROM club_reports WHERE club=? ORDER BY resolved IS NULL DESC,created DESC LIMIT 100'
        )
          .bind(club)
          .all()
      ).results
    : undefined;
  const counters = staff
    ? await env.DB.prepare(
        `SELECT count(*) createdRooms,
 coalesce(sum(json_extract(summary,'$.inputs')),0) inputs,coalesce(sum(json_extract(summary,'$.socketMessages')),0) socketMessages,
 coalesce(sum(json_extract(summary,'$.saves')),0) saves,coalesce(sum(json_extract(summary,'$.alarms')),0) alarms
 FROM club_rooms WHERE club=?`
      )
        .bind(club)
        .first<{ inputs: number; socketMessages: number; saves: number }>()
    : null;
  const sampledObjectUsd = counters
    ? ((counters.inputs - counters.socketMessages * 0.95) * rates.objectRequests[1] +
        counters.saves * rates.objectWrites[1]) /
      1e6
    : 0;
  const usage = staff
    ? {
        ...data.usage,
        leagues: await leagueTotals(env.DB, club),
        seasons: await leagueUsage(env.DB, club),
        ...counters,
        sampledObjectUsd,
        openRooms: rooms.length,
        idleTables: tables.filter(t => !t.players).length,
        occupiedTables: tables.filter(t => t.players > 0).length,
        rooms: rooms.flatMap(r => (r.summary ? [JSON.parse(r.summary)] : [])),
      }
    : undefined;
  return {
    ...info,
    ...(!staff && manager(c.role) ? { joinCode: code } : {}),
    members: active.map(m => ({ ...m, isOnline: online.has(m.playerId) })),
    ...(staff || moderator(c.role)
      ? { requests: members.filter(m => m.state !== 'active'), history }
      : {}),
    tables: tables.map(table =>
      Object.fromEntries(
        Object.entries(table).filter(
          ([key]) => !['inputs', 'saves', 'socketMessages', 'alarms'].includes(key)
        )
      )
    ),
    tournaments: data.tournaments.map(event => ({
      ...event,
      canManage: !staff && manager(c.role),
    })),
    leaderboard: data.leaderboard.map(r => ({ ...r, username: names.get(String(r.playerId)) })),
    reports,
    usage,
  };
}

export async function clubRoute(req: Request, env: Env, player: string, ctx: ExecutionContext) {
  const db = env.DB,
    now = Date.now(),
    post = req.method === 'POST';
  const path = new URL(req.url).pathname.replace(/\/$/, '').split('/').slice(3);
  const [id, action] = path;
  const input = post ? await req.json().catch(() => null) : null;
  if (post) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
    const minute = Math.floor(now / 60000);
    const limited = await db
      .prepare(
        `INSERT INTO club_limits VALUES(?,?,1) ON CONFLICT(player) DO UPDATE SET
    attempts=CASE WHEN minute_bucket=excluded.minute_bucket THEN attempts+1 ELSE 1 END,minute_bucket=excluded.minute_bucket
    WHERE minute_bucket<>excluded.minute_bucket OR attempts<30 RETURNING attempts`
      )
      .bind(player, minute)
      .first();
    if (!limited)
      return failure(
        429,
        'Too many club changes',
        'CLUB_RATE_LIMIT',
        undefined,
        60 - (Math.floor(now / 1000) % 60)
      );
  }
  if (!id && !post) {
    const rows = await db
      .prepare(
        `SELECT c.id,c.name,c.description,c.created,c.status,m.state,m.role FROM poker_clubs c
    JOIN club_members m ON c.id=m.club WHERE m.player=? AND m.state!='banned' AND c.status!='archived'
    ORDER BY m.updated DESC,c.id`
      )
      .bind(player)
      .all();
    return success({ clubs: rows.results });
  }
  if (!id && post) {
    const parsed = profile.safeParse(input);
    if (!parsed.success) return invalid();
    const key = crypto.randomUUID(),
      code = crypto.randomUUID();
    const result = await db.batch([
      db
        .prepare(
          `INSERT INTO poker_clubs SELECT ?,?,?,?,'active',?,1,? WHERE
       (SELECT count(*) FROM club_members m JOIN poker_clubs c ON c.id=m.club WHERE m.player=? AND m.role='owner' AND c.status!='archived')<10`
        )
        .bind(key, parsed.data.name, parsed.data.description, code, now, key, player),
      db
        .prepare(
          "INSERT INTO club_members SELECT id,?,'owner','active',? FROM poker_clubs WHERE id=?"
        )
        .bind(player, now, key),
      db
        .prepare(
          "INSERT INTO club_audit SELECT id,id,?,'create',NULL,? FROM poker_clubs WHERE id=?"
        )
        .bind(player, now, key),
    ]);
    return result[0]?.meta.changes
      ? success({ id: key, ...parsed.data, role: 'owner', joinCode: code })
      : failure(409, 'Club ownership limit reached', 'CLUB_OWNERSHIP_LIMIT');
  }
  const leagues = action === 'templates' || action === 'seasons';
  if (!id || (path.length > 2 && !leagues)) return missing();
  const joining = id === 'join' && post && !action;
  const data = input as Record<string, unknown>;
  const key = uuid.safeParse(joining ? data.code : id);
  if (!key.success) return invalid();
  const c = await db
    .prepare(
      `SELECT c.*,m.role,m.state FROM poker_clubs c LEFT JOIN club_members m ON m.club=c.id AND m.player=?
 WHERE ` + (joining ? 'c.code=?' : 'c.id=?')
    )
    .bind(player, key.data)
    .first<Club>();
  if (!c || c.status !== 'active' || c.state === 'banned') return missing();
  const club = c.id,
    role = c.role,
    active = c.state === 'active';
  if (leagues) {
    if (!active) return missing();
    return leagueRoute(
      env,
      club,
      player,
      manager(role),
      path.slice(1),
      post,
      input,
      new URL(req.url)
    );
  }
  if (!post) {
    if (!active) return missing();
    if (action && !['lobby', 'leaderboard', 'members'].includes(action)) return missing();
    const full = await view(env, c);
    if (action === 'members') return success({ members: full.members });
    if (action === 'leaderboard') return success({ leaderboard: full.leaderboard });
    return success(full);
  }
  const op = joining ? 'request' : action;
  if (!op || (!joining && op === 'request')) return missing();
  if (
    !active &&
    !joining &&
    !(op === 'accept' && c.state === 'invited') &&
    !(op === 'decline' && ['invited', 'pending'].includes(c.state ?? ''))
  )
    return missing();
  // Optimistic revision lock covers all role, membership and code changes.
  // Each statement in the D1 batch is conditional on this writer's stamp.
  const stamp = crypto.randomUUID();
  const guard = 'EXISTS(SELECT 1 FROM poker_clubs WHERE id=? AND stamp=?)';
  const q = (sql: string, ...values: (string | number | null)[]) =>
    db.prepare(sql + ' AND ' + guard).bind(...values, club, stamp);
  const writes: D1PreparedStatement[] = [];
  let target: string | null = null,
    notice: string | undefined,
    detail: string | undefined,
    refresh = false,
    newCode: string | undefined;
  let column = '',
    args: (string | number)[] = [];
  if (op === 'update') {
    if (!manager(role)) return denied();
    const parsed = profile.safeParse(input);
    if (!parsed.success) return invalid();
    column = ',name=?,description=?';
    args = [parsed.data.name, parsed.data.description];
  } else if (op === 'rotate-code') {
    if (!manager(role)) return denied();
    newCode = crypto.randomUUID();
    column = ',code=?';
    args = [newCode];
  } else if (op === 'archive') {
    if (role !== 'owner') return denied();
    if (
      await db
        .prepare(`SELECT 1 FROM club_rooms WHERE club=?1 AND closed IS NULL
          UNION ALL SELECT 1 FROM community_games WHERE (home=?1 OR away=?1) AND state IN ('opening','open') LIMIT 1`)
        .bind(club)
        .first()
    )
      return failure(409, 'Close open games first', 'CLUB_GAMES_OPEN');
    column = ",status='archived'";
    writes.push(q("DELETE FROM player_inbox WHERE ref=? AND kind GLOB 'club_*'",club));
  } else if (op === 'announce' || op === 'report') {
    const parsed = message.safeParse(data.message);
    if (!parsed.success) return invalid();
    if (op === 'announce') {
      if (!manager(role)) return denied();
      notice = 'club_announcement';
      detail = parsed.data;
    } else {
      // A report is visible only to platform staff, never to the reported club.
      const result = await db
        .prepare(
          `INSERT INTO club_reports SELECT ?,?,?,?,?,NULL,NULL WHERE
       (SELECT count(*) FROM club_reports WHERE reporter=? AND created>?)<10`
        )
        .bind(stamp, club, player, parsed.data, now, player, now - 86400000)
        .run();
      return result.meta.changes
        ? success({ id: stamp })
        : failure(429, 'Report limit reached', 'CLUB_REPORT_LIMIT');
    }
  } else if (
    [
      'request',
      'accept',
      'decline',
      'leave',
      'invite',
      'approve',
      'reject',
      'remove',
      'role',
      'ban',
      'unban',
      'transfer',
    ].includes(op)
  ) {
    const self = ['request', 'accept', 'decline', 'leave'].includes(op);
    if (!self && !moderator(role)) return denied();
    const other = uuid.safeParse(self ? player : data.playerId);
    if (!other.success || (!self && other.data === player)) return invalid();
    target = other.data;
    const existing = await db
      .prepare('SELECT state,role FROM club_members WHERE club=? AND player=?')
      .bind(club, target)
      .first<{ state: string; role: string }>();
    if (existing?.role === 'owner') return denied();
    if (!self && existing && existing.role !== 'member' && role !== 'owner') return denied();
    let next: string | null = null,
      rank = 'member';
    if (op === 'request' || op === 'invite') {
      if (existing) return stale();
      if (
        !self &&
        !(await db
          .prepare(
            `SELECT 1 FROM players i WHERE i.id=?2 AND NOT EXISTS(SELECT 1 FROM block_list
       WHERE (blocker_id=?1 AND blocked_id=?2) OR (blocked_id=?1 AND blocker_id=?2))`
          )
          .bind(player, target)
          .first())
      )
        return failure(404, 'Player unavailable');
      if (
        await db
          .prepare('SELECT 1 FROM club_members WHERE club=? LIMIT 1 OFFSET 99')
          .bind(club)
          .first()
      )
        return failure(409, 'Club roster full', 'CLUB_ROSTER_FULL');
      next = self ? 'pending' : 'invited';
      notice = self ? 'club_request' : 'club_invite';
    } else if (op === 'accept' || op === 'approve') {
      if (existing?.state !== (self ? 'invited' : 'pending')) return stale();
      next = 'active';
      notice = 'club_joined';
    } else if (op === 'role' || op === 'transfer') {
      if (role !== 'owner') return denied();
      if (existing?.state !== 'active') return stale();
      if (op === 'transfer') {
        writes.push(
          q("UPDATE club_members SET role='manager' WHERE club=? AND player=?", club, player)
        );
        rank = 'owner';
      } else {
        const val = z.enum(['manager', 'moderator', 'member']).safeParse(data.role);
        if (!val.success) return invalid();
        rank = val.data;
      }
      next = 'active';
      refresh = true;
    } else if (op === 'ban' || op === 'remove' || op === 'leave') {
      if (existing?.state !== 'active') return stale();
      if (op === 'ban') next = 'banned';
      refresh = true;
    } else if (
      op === 'unban'
        ? existing?.state !== 'banned'
        : !['pending', 'invited'].includes(existing?.state ?? '')
    )
      return stale();
    if (next)
      writes.push(
        q(
          `INSERT OR REPLACE INTO club_members SELECT ?,?,?,?,? WHERE 1`,
          club,
          target,
          rank,
          next,
          now
        )
      );
    else writes.push(q('DELETE FROM club_members WHERE club=? AND player=?', club, target));
    if (
      (refresh && op !== 'role' && op !== 'transfer') ||
      op === 'decline' ||
      op === 'reject' ||
      op === 'accept'
    )
      writes.push(
        q("DELETE FROM player_inbox WHERE player=? AND ref=? AND kind LIKE 'club_%'", target, club)
      );
  } else return missing();
  if (notice) {
    const audience =
      notice === 'club_request'
        ? "i.state='active' AND i.role!='member'"
        : notice === 'club_announcement'
          ? "i.state='active'"
          : 'i.player=?';
    const pref = notice === 'club_announcement' ? 'announcements' : 'social';
    writes.push(
      q(
        `INSERT OR IGNORE INTO player_inbox(player,kind,event,actor,ref,detail,created)
    SELECT i.player,?2,?3,?1,?,?,? FROM club_members i WHERE i.club=? AND ` +
          audience +
          ' AND ' +
          blocked +
          ` AND coalesce((SELECT json_extract(settings,'$.` +
          pref +
          `') FROM inbox_settings WHERE player=i.player),1)`,
        player,
        notice,
        stamp,
        club,
        JSON.stringify({ name: c.name, message: detail }),
        now,
        club,
        ...(audience === 'i.player=?' ? [target] : [])
      )
    );
  }
  const result = await db.batch([
    db
      .prepare(
        'UPDATE poker_clubs SET stamp=?,revision=revision+1' +
          column +
          " WHERE id=? AND revision=? AND status='active'" +
          (op === 'archive' ? ` AND NOT EXISTS(SELECT 1 FROM community_games WHERE
           (home=poker_clubs.id OR away=poker_clubs.id) AND state IN ('opening','open'))` : '') +
          (op === 'transfer'
            ? ` AND (SELECT count(*) FROM club_members m JOIN poker_clubs c ON m.club=c.id
            WHERE m.player=? AND m.role='owner' AND c.status!='archived')<10`
            : '')
      )
      .bind(stamp, ...args, club, c.revision, ...(op === 'transfer' ? [target] : [])),
    ...writes,
    q('INSERT INTO club_audit SELECT ?,?,?,?,?,? WHERE 1', stamp, club, player, op, target, now),
  ]);
  if (!result[0]?.meta.changes) {
    if (
      op === 'transfer' &&
      (await db
        .prepare(
          `SELECT 1 FROM club_members m JOIN poker_clubs c ON m.club=c.id
      WHERE m.player=? AND m.role='owner' AND c.status!='archived' LIMIT 1 OFFSET 9`
        )
        .bind(target)
        .first())
    )
      return failure(409, 'Club ownership limit reached', 'CLUB_OWNERSHIP_LIMIT');
    return stale();
  }
  if (notice) ctx.waitUntil(pushClub(env, stamp));
  if (refresh || ['archive','update','unban','reject','decline'].includes(op))
    ctx.waitUntil(refreshMembers(env, club, op, target));
  const synchronized = refresh ? await refreshRooms(env, club) : true;
  return success({ id: club, action: op, playerId: target, joinCode: newCode, synchronized });
}

async function refreshMembers(
  env: Env,
  clubId: string,
  action: string,
  target: string | null = null
) {
  const rows =
    target && action !== 'transfer'
      ? { results: [] }
      : await env.DB.prepare("SELECT player FROM club_members WHERE club=? AND state='active'")
          .bind(clubId)
          .all<{ player: string }>();
  const players = new Set(rows.results.map(row => row.player));
  if (target) players.add(target);
  await fanout(env, [...players], false, { type: 'club_changed', clubId, action });
}

async function pushClub(env: InboxEnv, stamp: string) {
  const rows = await env.DB.prepare(
    "SELECT player FROM player_inbox WHERE event=? AND kind LIKE 'club_%'"
  )
    .bind(stamp)
    .all<{ player: string }>();
  if (rows.results.length)
    await fanout(
      env,
      rows.results.map(r => r.player)
    );
}

export async function staffClubs(
  req: Request,
  env: Env,
  actor: string,
  path: string,
  filter: string,
  limit: number,
  offset: number,
  log: (
    action: string,
    target: string,
    outcome?: string,
    note?: string,
    details?: string,
    id?: string
  ) => D1PreparedStatement
) {
  const db = env.DB,
    now = Date.now();
  if (path === 'clubs' && req.method === 'GET') {
    await log('clubs', filter).run();
    const rows = await db
      .prepare(
        `SELECT id,name,status,created,
    (SELECT count(*) FROM club_members WHERE club=c.id AND state='active') members,
    (SELECT count(*) FROM club_reports WHERE club=c.id AND resolved IS NULL) reports FROM poker_clubs c
    WHERE ?='' OR id=? ORDER BY reports DESC,created DESC,id LIMIT ? OFFSET ?`
      )
      .bind(filter, filter, limit, offset)
      .all();
    return success(rows.results);
  }
  const key = path.split('/')[1]!;
  if (!uuid.safeParse(key).success || path !== 'clubs/' + key) return missing();
  const c = await db.prepare('SELECT * FROM poker_clubs WHERE id=?').bind(key).first<Club>();
  if (!c) return missing();
  if (req.method === 'GET') {
    await log('club_review', key).run();
    return success(await view(env, c, true));
  }
  if (req.method !== 'POST') return invalid();
  const parsed = z
    .object({
      action: z.enum(['suspend', 'restore', 'resolve']),
      reason: message,
      reportId: uuid.optional(),
    })
    .strict()
    .safeParse(await req.json().catch(() => null));
  if (!parsed.success) return invalid();
  const { action, reason, reportId } = parsed.data;
  const stmt =
    action === 'resolve'
      ? db
          .prepare(
            'UPDATE club_reports SET resolved=?,resolution=? WHERE id=? AND club=? AND resolved IS NULL'
          )
          .bind(now, reason, reportId ?? '', key)
      : db
          .prepare(
            'UPDATE poker_clubs SET status=?,revision=revision+1,stamp=? WHERE id=? AND status=? AND revision=?'
          )
          .bind(
            action === 'suspend' ? 'suspended' : 'active',
            crypto.randomUUID(),
            key,
            action === 'suspend' ? 'active' : 'suspended',
            c.revision
          );
  const result = await db.batch([
    stmt,
    db
      .prepare(
        `INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
 SELECT ?,?,?,'admin',?,?,?,?,CASE WHEN changes()>0 THEN 'applied' ELSE 'conflict' END`
      )
      .bind(
        crypto.randomUUID(),
        now,
        actor,
        'club_' + action,
        key,
        reason,
        JSON.stringify({ reportId })
      ),
  ]);
  if (!result[0]?.meta.changes) return stale();
  if (action !== 'resolve') await refreshMembers(env, key, action);
  return success({
    id: key,
    action,
    synchronized: action === 'resolve' || (await refreshRooms(env, key)),
  });
}
