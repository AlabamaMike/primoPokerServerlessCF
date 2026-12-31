import { z } from 'zod';
import {
  CompetitionSchema,
  GroupInviteSchema,
  GroupReplySchema,
  GroupSchema,
  GameRevisionSchema,
  MoveNightSchema,
  NightSchema,
  TableConfigSchema,
} from '@primo-poker/shared';
import { dates } from './season-calendar';
import { failure, success } from './cases';
import { fanout, type InboxEnv } from './inbox';

type Env = InboxEnv & { GAME_TABLES: DurableObjectNamespace };
type Game = {
  zone: string;
  id: string;
  circle: string | null;
  home: string | null;
  away: string | null;
  organizer: string;
  state: string;
  revision: number;
  starts: number;
  settings: string;
  summary: string | null;
  canManage: number;
  canRespond: number;
};
const missing = () => failure(404, 'Community item unavailable', 'COMMUNITY_NOT_FOUND');
const denied = () => failure(403, 'Organizer permission required', 'COMMUNITY_FORBIDDEN');
const stale = () => failure(409, 'Unavailable or changed. Refresh first.', 'COMMUNITY_CONFLICT');
const invalid = (field = 'body') =>
  failure(400, 'Invalid community request', 'INVALID_COMMUNITY_INPUT', field);
const manager = "m.role IN ('owner','manager') AND m.state='active'";
const unblocked = (a: string, b: string) => `NOT EXISTS(SELECT 1 FROM block_list b WHERE
 (b.blocker_id=${a} AND b.blocked_id=${b}) OR (b.blocker_id=${b} AND b.blocked_id=${a}))`;
const activeGroup = `SELECT g.id,g.name,g.owner,u.username ownerName,p.accepted,p.ticket,p.role FROM group_people p
 JOIN friend_groups g ON p.circle=g.id JOIN players u ON u.id=g.owner WHERE p.player=?1 AND g.archived IS NULL AND ${unblocked('g.owner', 'p.player')}`;
const games = `SELECT g.id,g.series,g.organizer,g.circle,g.home,g.away,g.settings,g.state,g.revision,
 g.starts,g.zone,g.summary,h.name homeName,a.name awayName,
 EXISTS(SELECT 1 FROM community_access x WHERE x.room=g.id AND x.player=?1
 AND x.role IN ('owner','manager') AND (x.side IS NULL OR x.side=g.home)) canManage,
 EXISTS(SELECT 1 FROM community_access x WHERE x.room=g.id AND x.player=?1
 AND x.role IN ('owner','manager') AND x.side=g.away AND x.player<>g.organizer
 AND ${unblocked('g.organizer', 'x.player')}) canRespond
 FROM community_games g LEFT JOIN poker_clubs h ON g.home=h.id LEFT JOIN poker_clubs a ON g.away=a.id
 WHERE EXISTS(SELECT 1 FROM community_access x WHERE x.room=g.id AND x.player=?1)
 AND (g.state<>'proposed' OR canManage OR canRespond)`;
function describe({ settings, summary, canManage, canRespond, ...g }: Game) {
  return {
    ...g,
    settings: JSON.parse(settings),
    summary: summary ? JSON.parse(summary) : null,
    canManage: !!canManage,
    canRespond: !!canRespond && g.state === 'proposed',
  };
}
const nsTable = (env: Env, id: string) => env.GAME_TABLES.get(env.GAME_TABLES.idFromName(id));

// The inbox is a hint only. Authorization is re-read at acceptance, opening and table input.
async function notify(env: Env, actor: string, ref: string, kind: string, event: string) {
  const invite = kind === 'group_invite';
  const recipients = invite
    ? `SELECT player FROM group_people WHERE circle=?1 AND accepted IS NULL
  AND ticket IN (SELECT value FROM json_each(?2))`
    : `SELECT player FROM community_access WHERE room=?1 AND (?2<>'club_challenge'
 OR (role IN ('owner','manager') AND side=(SELECT away FROM community_games WHERE id=?1)))`;
  const pref = invite ? 'social' : kind.startsWith('club_') ? 'tournaments' : 'tables';
  const rows = await env.DB.prepare(
    `INSERT OR IGNORE INTO player_inbox(player,kind,event,actor,ref,created)
 SELECT DISTINCT r.player,?3,?4,?5,?1,?6 FROM (${recipients}) r
 LEFT JOIN inbox_settings s ON s.player=r.player
 WHERE r.player<>?5 AND coalesce(json_extract(s.settings,'$.${pref}'),1)
 AND ${unblocked('r.player', '?5')} RETURNING player`
  )
    .bind(ref, invite ? event : kind, kind, crypto.randomUUID(), actor, Date.now())
    .all<{ player: string }>();
  if (rows.results.length)
    await fanout(
      env,
      rows.results.map(r => r.player)
    );
}

async function group(
  req: Request,
  env: Env,
  user: string,
  id: string | undefined,
  op: string | undefined,
  body: unknown,
  ctx: ExecutionContext
) {
  const db = env.DB;
  if (!id) {
    const input = GroupSchema.safeParse(body);
    if (!input.success) return invalid('name');
    const circle = crypto.randomUUID();
    const [result] = await db.batch([
      db
        .prepare(
          `INSERT INTO friend_groups(id,owner,name,created) SELECT ?1,?2,?3,?4
    WHERE (SELECT count(*) FROM friend_groups WHERE owner=?2 AND archived IS NULL)<10`
        )
        .bind(circle, user, input.data.name, Date.now()),
      db
        .prepare(
          "INSERT INTO group_people SELECT id,owner,?,'owner',created FROM friend_groups WHERE id=?"
        )
        .bind(crypto.randomUUID(), circle),
    ]);
    return result?.meta.changes ? success({ id: circle }) : stale();
  }
  const row = await db
    .prepare(activeGroup + ' AND g.id=?2')
    .bind(user, id)
    .first<{ owner: string; accepted: number | null; role: string; name: string }>();
  if (!row) return missing();
  const owner = row.owner === user;
  if (!op && req.method === 'GET') {
    if (!row.accepted) return missing();
    const members = await db
      .prepare(
        `SELECT p.player playerId,u.username,p.accepted,p.role,
   CASE WHEN ?2 OR p.player=?3 THEN p.ticket END ticket FROM group_people p JOIN players u ON u.id=p.player
   WHERE p.circle=?1 AND (?2 OR p.accepted IS NOT NULL) AND ${unblocked('p.player', '?3')}
   ORDER BY p.role,p.player`
      )
      .bind(id, Number(owner), user)
      .all();
    return success({ id, ...row, members: members.results });
  }
  if (req.method !== 'POST') return missing();
  if (op === 'invite') {
    if (!owner) return denied();
    const input = GroupInviteSchema.safeParse(body);
    if (!input.success) return invalid('playerIds');
    const { playerIds, role } = input.data;
    if (new Set(playerIds).size !== playerIds.length || playerIds.includes(user))
      return invalid('playerIds');
    const list = playerIds.map(player => ({ player, ticket: crypto.randomUUID() }));
    // A single conditional insert makes a batch all-or-nothing even with concurrent blocks.
    const result = await db
      .prepare(
        `WITH candidates AS (
   SELECT json_extract(value,'$.player') player,json_extract(value,'$.ticket') ticket FROM json_each(?1)),
   eligible AS (SELECT * FROM candidates c WHERE EXISTS(SELECT 1 FROM friend_relationships
   WHERE status='accepted' AND ((sender_id=?2 AND receiver_id=c.player) OR (receiver_id=?2 AND sender_id=c.player)))
   AND ${unblocked('c.player', '?2')} AND NOT EXISTS(SELECT 1 FROM group_people WHERE circle=?3 AND player=c.player))
   INSERT INTO group_people SELECT ?3,player,ticket,?4,NULL FROM eligible
   WHERE (SELECT count(*) FROM eligible)=?5 AND (SELECT count(*) FROM group_people WHERE circle=?3)+?5<=50
   AND EXISTS(SELECT 1 FROM friend_groups WHERE id=?3 AND owner=?2 AND archived IS NULL)
   AND (SELECT count(*) FROM player_inbox WHERE actor=?2 AND kind='group_invite' AND created>?6)<100`
      )
      .bind(JSON.stringify(list), user, id, role, list.length, Date.now() - 3600000)
      .run();
    if (!result.meta.changes) return stale();
    ctx.waitUntil(notify(env, user, id, 'group_invite', JSON.stringify(list.map(i => i.ticket))));
    return success({ invitations: list });
  }
  if (op === 'archive') {
    if (!owner) return denied();
    if (!z.object({}).strict().safeParse(body).success) return invalid();
    const [result] = await db.batch([
      db
        .prepare(
          `UPDATE friend_groups SET archived=? WHERE id=? AND archived IS NULL AND NOT EXISTS(
    SELECT 1 FROM community_games WHERE circle=? AND state IN ('open','opening'))`
        )
        .bind(Date.now(), id, id),
      db
        .prepare(
          'DELETE FROM group_people WHERE circle=? AND EXISTS(SELECT 1 FROM friend_groups WHERE id=? AND archived IS NOT NULL)'
        )
        .bind(id, id),
      db
        .prepare(
          "DELETE FROM player_inbox WHERE ref=? AND kind='group_invite' AND EXISTS(SELECT 1 FROM friend_groups WHERE id=? AND archived IS NOT NULL)"
        )
        .bind(id, id),
    ]);
    return result?.meta.changes ? success({ id }) : stale();
  }
  if (!op || !['accept', 'decline', 'leave', 'revoke'].includes(op)) return missing();
  if (owner !== (op === 'revoke')) return denied();
  const reply = GroupReplySchema.safeParse(body);
  if (!reply.success) return invalid('ticket');
  const ticket = reply.data.ticket;
  const target = await db
    .prepare("SELECT player FROM group_people WHERE circle=? AND ticket=? AND role<>'owner'")
    .bind(id, ticket)
    .first<string>('player');
  if (!target || (!owner && user !== target)) return stale();
  const change =
    op === 'accept'
      ? db
          .prepare(
            `UPDATE group_people SET accepted=?1 WHERE ticket=?2 AND player=?3
  AND accepted IS NULL AND ${unblocked('?3', '?4')}`
          )
          .bind(Date.now(), ticket, user, row.owner)
      : db
          .prepare(
            'DELETE FROM group_people WHERE ticket=?' +
              (owner ? '' : op === 'leave' ? ' AND accepted IS NOT NULL' : ' AND accepted IS NULL')
          )
          .bind(ticket);
  const [result] = await db.batch([
    change,
    db
      .prepare(
        "DELETE FROM player_inbox WHERE ref=? AND kind='group_invite' AND player=? AND changes()>0"
      )
      .bind(id, target),
  ]);
  if (!result?.meta.changes) return stale();
  if (op === 'leave' || op === 'revoke') {
    const rooms = await db
      .prepare("SELECT id FROM community_games WHERE circle=? AND state='open'")
      .bind(id)
      .all<{ id: string }>();
    const refreshed = await Promise.allSettled(
      rooms.results.map(async r => {
        const res = await nsTable(env, r.id).fetch('https://internal/club/refresh', {
          method: 'POST',
        });
        await res.body?.cancel();
        return res.ok;
      })
    );
    return success({
      id,
      action: op,
      synchronized: refreshed.every(r => r.status === 'fulfilled' && r.value),
    });
  }
  return success({ id, action: op });
}

async function createGames(
  env: Env,
  user: string,
  kind: string,
  body: unknown,
  ctx: ExecutionContext
) {
  const db = env.DB,
    now = Date.now(),
    series = crypto.randomUUID();
  let starts = [now],
    zone = 'UTC',
    circle: string | null = null,
    home: string | null = null,
    away: string | null = null,
    settings: object;
  if (kind === 'nights') {
    const input = NightSchema.safeParse(body);
    if (!input.success) return invalid(String(input.error.issues[0]?.path[0] ?? 'body'));
    const { groupId, schedule, ...cash } = input.data;
    if (cash.maxBuyIn < cash.minBuyIn || cash.minBuyIn < cash.bigBlind) return invalid('minBuyIn');
    if (schedule) {
      try {
        starts = dates(schedule, now).starts;
      } catch {
        return invalid('schedule');
      }
      if (starts.length > 12 || !starts.length) return invalid('schedule');
      zone = schedule.timeZone;
    }
    circle = groupId;
    settings = cash;
  } else {
    const input = CompetitionSchema.safeParse(body);
    if (!input.success) return invalid(String(input.error.issues[0]?.path[0] ?? 'body'));
    const { clubId, opponentId, tournament: t } = input.data;
    if (opponentId === clubId || (opponentId && t.maxPlayers % 2)) return invalid('opponentId');
    if (
      t.minPlayers > t.maxPlayers ||
      t.maxPlayers > 4 * t.seatsPerTable ||
      t.bigBlind > t.buyIn ||
      t.prizePercentages.length > t.minPlayers ||
      t.prizePercentages.reduce((a, b) => a + b, 0) !== 100 ||
      t.prizePercentages.some((p, i) => i > 0 && p > t.prizePercentages[i - 1]!)
    )
      return invalid('tournament');
    home = clubId;
    away = opponentId ?? null;
    settings = t;
  }
  const occurrences = starts.map(startsAt => ({ id: crypto.randomUUID(), startsAt }));
  const result = await db
    .prepare(
      `INSERT INTO community_games
 (id,series,organizer,circle,home,away,settings,starts,zone,created,state)
 SELECT json_extract(value,'$.id'),?1,?2,?3,?4,?5,?6,json_extract(value,'$.startsAt'),?7,?8,?9 FROM json_each(?10)
 WHERE (SELECT count(*) FROM community_games WHERE organizer=?2 AND created>?8-86400000)+json_array_length(?10)<=48
 AND (EXISTS(SELECT 1 FROM friend_groups WHERE id=?3 AND owner=?2 AND archived IS NULL)
 OR (EXISTS(SELECT 1 FROM club_members m JOIN poker_clubs c ON c.id=m.club WHERE m.club=?4 AND m.player=?2
 AND c.status='active' AND ${manager}) AND (?5 IS NULL OR EXISTS(
 SELECT 1 FROM club_members m JOIN poker_clubs c ON c.id=m.club WHERE m.club=?5 AND m.player<>?2
 AND c.status='active' AND ${manager} AND ${unblocked('?2', 'm.player')}))))`
    )
    .bind(
      series,
      user,
      circle,
      home,
      away,
      JSON.stringify(settings),
      zone,
      now,
      away ? 'proposed' : 'scheduled',
      JSON.stringify(occurrences)
    )
    .run();
  if (!result.meta.changes) return denied();
  ctx.waitUntil(
    notify(
      env,
      user,
      occurrences[0]!.id,
      away ? 'club_challenge' : home ? 'club_competition' : 'poker_night',
      series
    )
  );
  return success({ series, occurrences });
}

async function openGame(env: Env, g: Game, user: string) {
  if (g.state === 'open') return success({ tableId: g.id });
  if (!['scheduled', 'opening'].includes(g.state) || g.starts > Date.now()) return stale();
  if (g.home && !g.canManage) return denied();
  const { buyIn, minPlayers, seatsPerTable, prizePercentages, handsPerLevel, ...values } =
    JSON.parse(g.settings);
  const config = TableConfigSchema.parse({
    ...values,
    id: g.id,
    isPrivate: true,
    smallBlind: Math.floor(values.bigBlind / 2),
    maxPlayers: Math.min(10, values.maxPlayers),
    gameFormat: g.home ? 'tournament' : 'cash',
    ...(g.home ? { minBuyIn: buyIn, maxBuyIn: buyIn } : {}),
  });
  const res = await nsTable(env, g.id).fetch(
    'https://internal/' + (g.home ? 'create-tournament' : 'create'),
    {
      method: 'POST',
      headers: { 'X-Creator-ID': user, 'X-Community-Revision': String(g.revision) },
      body: JSON.stringify({
        config: { ...config, maxPlayers: values.maxPlayers },
        handsPerLevel,
        settings: { minPlayers, seatsPerTable, prizePercentages },
      }),
    }
  );
  const reply = await res.json<{ error?: string; code?: string }>();
  if (!res.ok)
    return failure(
      res.status,
      reply.error ?? 'Game unavailable',
      reply.code ?? 'COMMUNITY_CONFLICT'
    );
  return success({ tableId: g.id });
}

async function game(
  req: Request,
  env: Env,
  user: string,
  id: string,
  op: string | undefined,
  body: unknown,
  ctx: ExecutionContext
) {
  const db = env.DB;
  const g = await db
    .prepare(games + ' AND g.id=?2')
    .bind(user, id)
    .first<Game>();
  if (!g) return missing();
  if (!op && req.method === 'GET') return success(describe(g));
  if (req.method !== 'POST' || !op) return missing();
  if (op === 'open') {
    if (!z.object({}).strict().safeParse(body).success) return invalid();
    return openGame(env, g, user);
  }
  const input = (op === 'move' ? MoveNightSchema : GameRevisionSchema).safeParse(body);
  if (!input.success) return invalid();
  const rev = input.data.revision;
  if (rev !== g.revision) return stale();
  const respond = op === 'approve' || op === 'decline';
  if (respond ? !g.canRespond : !g.canManage) return denied();
  let state: string,
    starts = g.starts,
    zone = g.zone;
  if (respond) {
    if (g.state !== 'proposed') return stale();
    state = op === 'approve' ? 'scheduled' : 'cancelled';
  } else if (op === 'move') {
    if (!g.circle || g.state !== 'scheduled' || g.starts <= Date.now()) return stale();
    const move = MoveNightSchema.parse(body);
    zone = move.timeZone;
    try {
      starts = dates(
        {
          firstLocal: move.firstLocal,
          timeZone: zone,
          frequency: 'weekly',
          endsOn: move.firstLocal.slice(0, 10),
        },
        Date.now()
      ).starts[0]!;
    } catch {
      return invalid('firstLocal');
    }
    state = 'scheduled';
  } else if (op === 'cancel') {
    if (!['scheduled', 'proposed'].includes(g.state)) return stale();
    state = 'cancelled';
  } else return missing();
  const result = await db
    .prepare(
      `UPDATE community_games SET starts=?1,zone=?2,state=?3,revision=revision+1
 WHERE id=?4 AND revision=?5 AND state=?6 AND EXISTS(SELECT 1 FROM community_access x
 WHERE x.room=?4 AND x.player=?7 AND x.role IN ('owner','manager') AND x.side IS ?8)
 AND ${unblocked('?7', 'organizer')}`
    )
    .bind(starts, zone, state, id, rev, g.state, user, respond ? g.away : g.home)
    .run();
  if (!result.meta.changes) return stale();
  ctx.waitUntil(
    notify(
      env,
      user,
      id,
      g.circle
        ? 'poker_night_changed'
        : g.state === 'proposed' && state === 'cancelled'
          ? 'club_challenge'
          : 'club_competition',
      id
    )
  );
  return success({ id, revision: rev + 1, starts, zone, state });
}

export async function community(
  req: Request,
  env: Env,
  user: string,
  path: string,
  ctx: ExecutionContext
) {
  const url = new URL(req.url);
  const [, section, id, op, ...extra] = path.replace(/\/$/, '').split('/');
  const post = req.method === 'POST';
  if (extra.length || (id !== undefined && !z.string().uuid().safeParse(id).success))
    return missing();
  if (!section && !post) {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 100000 ||
      [...url.searchParams.keys()].some(k => k !== 'offset')
    )
      return invalid('offset');
    const [groups, events] = await Promise.all([
      env.DB.prepare(activeGroup + ' ORDER BY g.created DESC,g.id LIMIT 51 OFFSET ?2')
        .bind(user, offset)
        .all(),
      env.DB.prepare(
        games +
          ` ORDER BY CASE WHEN g.state IN ('closed','cancelled') THEN 1 ELSE 0 END,
    g.starts DESC,g.id LIMIT 51 OFFSET ?2`
      )
        .bind(user, offset)
        .all<Game>(),
    ]);
    return success({
      groups: groups.results.slice(0, 50),
      games: events.results.slice(0, 50).map(describe),
      hasMore: groups.results.length > 50 || events.results.length > 50,
      offset,
    });
  }
  if (url.search) return invalid('query');
  const body = post ? await req.json().catch(() => null) : null;
  if (section === 'groups' && (id || post)) return group(req, env, user, id, op, body, ctx);
  if (section === 'games' && id) return game(req, env, user, id, op, body, ctx);
  if (post && !id && (section === 'nights' || section === 'competitions'))
    return createGames(env, user, section, body, ctx);
  return missing();
}
