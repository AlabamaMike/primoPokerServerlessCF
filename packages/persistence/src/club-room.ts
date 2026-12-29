import type { GameTableState } from './game-table-do';

export async function openClubRoom(
  db: D1Database,
  club: string,
  creator: string,
  room: string,
  password = false
) {
  const now = Date.now();
  // Serialize the open-room limit against archival and membership changes.
  const result = await db.batch([
    db
      .prepare(
        `INSERT INTO club_rooms(room,club,creator,created)
      SELECT ?,c.id,m.player,? FROM poker_clubs c JOIN club_members m ON m.club=c.id
      WHERE c.id=? AND c.status='active' AND m.player=? AND m.state='active' AND m.role IN ('owner','manager')
      AND ?=0 AND (SELECT count(*) FROM club_rooms WHERE club=c.id AND closed IS NULL)<20`
      )
      .bind(room, now, club, creator, Number(password)),
    db
      .prepare(
        'UPDATE poker_clubs SET revision=revision+1 WHERE id=? AND EXISTS(SELECT 1 FROM club_rooms WHERE room=?)'
      )
      .bind(club, room),
    db
      .prepare(
        "INSERT INTO club_audit SELECT room,club,creator,'open_game',room,created FROM club_rooms WHERE room=?"
      )
      .bind(room),
    db
      .prepare(
        `SELECT 1 FROM poker_clubs c JOIN club_members m ON m.club=c.id WHERE c.id=?
      AND c.status='active' AND m.player=? AND m.state='active' AND m.role IN ('owner','manager')`
      )
      .bind(club, creator),
  ]);
  if (result[0]?.meta.changes) return 'opened';
  if (!result[3]?.results.length) return 'forbidden';
  return password ? 'password' : 'limit';
}

export async function clubRoster(db: D1Database, club: string) {
  const { results } = await db
    .prepare(
      `SELECT player,role FROM club_members m JOIN poker_clubs c ON c.id=m.club
    WHERE club=? AND c.status='active' AND m.state='active'`
    )
    .bind(club)
    .all<{ player: string; role: string }>();
  return new Map(results.map(r => [r.player, r.role]));
}

// Publish a small lobby projection. No deck, private player state, password or
// membership code can enter it. Inbox transitions and the watermark commit together.
export async function publishClub(db: D1Database, t: GameTableState, summary: object) {
  const c = t.config;
  const projection = JSON.stringify({
    ...summary,
    gameType: c.gameType,
    bettingStructure: c.bettingStructure,
    minBuyIn: c.minBuyIn,
    maxBuyIn: c.maxBuyIn,
    bigBlind: c.bigBlind,
    smallBlind: c.smallBlind,
    maxPlayers: c.maxPlayers,
    createdAt: t.createdAt,
    updated: t.lastActivity,
    ...t.clubUsage,
  });
  const done = t.clubClosed || t.tournament?.finishedAt;
  const now = Date.now();
  const results = await db.batch<{ player: string }>([
    db
      .prepare(
        `INSERT OR IGNORE INTO player_inbox(player,kind,event,ref,detail,created)
      SELECT m.player,CASE WHEN r.summary IS NULL THEN 'club_game' ELSE 'club_seat' END,?,r.club,?,?
      FROM club_rooms r JOIN club_members m ON r.club=m.club JOIN poker_clubs c ON c.id=m.club
      LEFT JOIN inbox_settings s ON s.player=m.player
      WHERE r.room=? AND r.revision<? AND r.closed IS NULL AND m.state='active' AND c.status='active' AND ?=0
        AND coalesce(json_extract(s.settings,?),1) AND (r.summary IS NULL OR
          (?=1 AND json_extract(r.summary,'$.players')>=? AND m.player NOT IN (SELECT value FROM json_each(?)))) RETURNING player`
      )
      .bind(
        t.tableId + ':' + t.lobbyRevision,
        JSON.stringify({ tableId: t.tableId, name: c.name, startsAt: t.tournament?.startsAt }),
        now,
        t.tableId,
        t.lobbyRevision,
        Number(!!done),
        t.tournament ? '$.tournaments' : '$.tables',
        Number(!t.tournament && t.players.size < c.maxPlayers),
        c.maxPlayers,
        JSON.stringify([...t.players.keys()])
      ),
    db
      .prepare(
        'UPDATE club_rooms SET revision=?,summary=?,closed=? WHERE room=? AND revision<? AND closed IS NULL'
      )
      .bind(t.lobbyRevision, projection, done ? now : null, t.tableId, t.lobbyRevision),
  ]);
  return results[0]!.results.map(r => r.player);
}
