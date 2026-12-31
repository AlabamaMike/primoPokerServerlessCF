import type { GameTableState } from './game-table-do';

export type CommunityRoom = {
  home: string | null;
  away: string | null;
  teams: Record<string, string>;
  recent: {
    gameId: string;
    tableNumber: number;
    winners: { playerId: string; amount: number }[];
  }[];
};

// Reserve the calendar occurrence inside the serialized table create. A move or
// cancellation winning the race invalidates the version used by the opener.
export async function reserveCommunity(
  db: D1Database,
  room: string,
  player: string,
  revision: number,
  event: boolean
) {
  return db
    .prepare(
      `UPDATE community_games SET state='opening' WHERE id=?1 AND revision=?2
  AND state IN ('scheduled','opening') AND starts<=?3 AND (home IS NOT NULL)=?4
  AND EXISTS(SELECT 1 FROM community_access x WHERE x.room=?1 AND x.player=?5
  AND x.role<>'viewer' AND (?4=0 OR (x.side=home AND x.role IN ('owner','manager'))))
  AND (SELECT count(*) FROM community_games g WHERE g.id<>?1 AND g.state IN ('opening','open')
   AND (g.circle=community_games.circle OR g.home IN (community_games.home,community_games.away)
    OR g.away IN (community_games.home,community_games.away)))<20
  RETURNING home,away`
    )
    .bind(room, revision, Date.now(), Number(event), player)
    .first<Pick<CommunityRoom, 'home' | 'away'>>();
}

export async function communityRoster(db: D1Database, id: string, c: CommunityRoom) {
  const rows = await db
    .prepare('SELECT player,role,side FROM community_access WHERE room=? ORDER BY side')
    .bind(id)
    .all<{ player: string; role: string; side: string | null }>();
  const roles = new Map<string, string>(),
    sides = new Map<string, string>();
  for (const { player, role, side } of rows.results) {
    // A dual member represents the host. Only the host can manage registrations.
    if (side === c.home || !roles.has(player)) {
      roles.set(player, side === c.home ? role : 'member');
      if (side) sides.set(player, side);
    }
  }
  return { roles, sides };
}

export function standings(t: GameTableState) {
  const c = t.community,
    e = t.tournament;
  if (!c?.home || !e) return undefined;
  const ids = e.field.length ? e.field : [...t.players.keys()];
  const results = (e.status === 'completed' ? e.finishes : []) ?? [];
  return [c.home, ...(c.away ? [c.away] : [])]
    .map(clubId => {
      const roster = ids.filter(id => c.teams[id] === clubId);
      const scored = results.filter(f => roster.includes(f.playerId));
      return {
        clubId,
        entrants: roster.length,
        points: scored.reduce((n, f) => n + ids.length + 1 - f.place, 0),
        prizes: scored.reduce((n, f) => n + f.prize, 0),
      };
    })
    .sort((a, b) => b.points - a.points);
}

export async function publishCommunity(db: D1Database, t: GameTableState, summary: object) {
  const state = t.clubClosed || t.tournament?.finishedAt ? 'closed' : 'open';
  const projection = { ...summary, standings: standings(t), finishedAt: t.tournament?.finishedAt };
  await db
    .prepare(
      `UPDATE community_games SET watermark=?,summary=?,state=?
 WHERE id=? AND watermark<? AND state IN ('opening','open')`
    )
    .bind(t.lobbyRevision, JSON.stringify(projection), state, t.tableId, t.lobbyRevision)
    .run();
}
