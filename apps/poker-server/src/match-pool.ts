import { fitsTable, type MatchTerms, type TableSummary } from '@primo-poker/persistence';

export const minute = 60000,
  day = 86400000;
export const initial: MatchTerms = {
  gameType: 'texas_holdem',
  bettingStructure: 'no_limit',
  smallBlind: 1,
  bigBlind: 2,
  maxPlayers: 6,
  buyIn: 100,
  autoConsolidate: false,
};
export type Ticket = {
  seq: number;
  id: string;
  player: string;
  target: string | null;
  terms: string;
  due: number;
  expires: number;
  room: string | null;
  deadline: number | null;
};
export type Job = {
  player: string;
  key: string;
  room: string;
  source: string | null;
  intent: string;
  created: number;
  result: string | null;
};
export type Counts = { waiting: number; held: number };
export type Listing = TableSummary & { bettingStructure: string };
export const publicTable = (t: TableSummary): t is Listing =>
  (!t.gameFormat || t.gameFormat === 'cash') && !!t.bettingStructure;
export const free = (t: TableSummary, counts: Map<string, Counts>) =>
  t.maxPlayers - t.playerCount - (t.reserved ?? 0) - (counts.get(t.id)?.held ?? 0);
export function rank(a: TableSummary, b: TableSummary) {
  return b.playerCount - a.playerCount || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}
export function pick(
  rooms: Listing[],
  counts: Map<string, Counts>,
  player: string,
  p: MatchTerms,
  target?: string | null
) {
  return rooms.find(
    t =>
      (!target || t.id === target) &&
      free(t, counts) > 0 &&
      fitsTable(t, p) &&
      !t.members?.some(m => m.id === player)
  );
}
export function sameRules(a: Listing, b: Listing) {
  return (
    a.gameType === b.gameType &&
    a.bettingStructure === b.bettingStructure &&
    a.maxPlayers === b.maxPlayers &&
    a.bigBlind === b.bigBlind &&
    a.smallBlind === b.smallBlind &&
    a.minBuyIn === b.minBuyIn &&
    a.maxBuyIn === b.maxBuyIn &&
    a.timeBank === b.timeBank
  );
}
export class MatchPool {
  constructor(protected sql: SqlStorage) {
    for (const ddl of [
      'CREATE TABLE IF NOT EXISTS mm_preferences(player TEXT PRIMARY KEY,settings TEXT)',
      'CREATE TABLE IF NOT EXISTS mm_queue(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,player TEXT UNIQUE,target TEXT,terms TEXT,due INTEGER,expires INTEGER,room TEXT,deadline INTEGER)',
      'CREATE INDEX IF NOT EXISTS mm_due ON mm_queue(room,due,seq)',
      'CREATE TABLE IF NOT EXISTS mm_jobs(player TEXT,key TEXT,room TEXT,source TEXT,intent TEXT,created INTEGER,result TEXT,PRIMARY KEY(player,key))',
      'CREATE INDEX IF NOT EXISTS mm_pending ON mm_jobs(room,created) WHERE result IS NULL',
      'CREATE INDEX IF NOT EXISTS mm_cleanup ON mm_jobs(created)',
      'CREATE TABLE IF NOT EXISTS mm_solo(room TEXT PRIMARY KEY,due INTEGER)',
      'CREATE TABLE IF NOT EXISTS mm_limits(player TEXT PRIMARY KEY,window INTEGER,n INTEGER)',
      'CREATE INDEX IF NOT EXISTS mm_windows ON mm_limits(window)',
    ])
      sql.exec(ddl);
  }
  prefs(player: string): MatchTerms {
    const row = this.sql
      .exec<{ settings: string }>('SELECT settings FROM mm_preferences WHERE player=?', player)
      .toArray()[0];
    return row ? JSON.parse(row.settings) : { ...initial };
  }
  ticket(player: string) {
    return this.sql.exec<Ticket>('SELECT * FROM mm_queue WHERE player=?', player).toArray()[0];
  }
  job(player: string, key: string) {
    return this.sql
      .exec<Job>('SELECT * FROM mm_jobs WHERE player=? AND key=?', player, key)
      .toArray()[0];
  }
  latest(player: string) {
    return this.sql
      .exec<Job>(
        'SELECT * FROM mm_jobs WHERE player=? ORDER BY created DESC,rowid DESC LIMIT 1',
        player
      )
      .toArray()[0];
  }
  listings(now: number) {
    return this.sql
      .exec<{ summary: string }>('SELECT summary FROM listings WHERE activity>=?', now - day)
      .toArray()
      .map(r => JSON.parse(r.summary) as TableSummary)
      .filter(publicTable)
      .sort(rank);
  }
  counts(now = Date.now()) {
    const rows = this.sql
      .exec<{ room: string; waiting: number; held: number }>(
        `
      SELECT room,sum(waiting) waiting,sum(held) held FROM (
       SELECT coalesce(room,target) room,1 waiting,room IS NOT NULL held FROM mm_queue
         WHERE due<=? AND expires>? AND (deadline IS NULL OR deadline>?)
       UNION ALL SELECT room,0,1 FROM mm_jobs WHERE result IS NULL AND created>?)
       WHERE room IS NOT NULL GROUP BY room`,
        now,
        now,
        now,
        now - minute
      )
      .toArray();
    return new Map(rows.map(r => [r.room, { waiting: r.waiting, held: r.held }]));
  }
  expired(now: number) {
    const old = this.sql
      .exec<Ticket>('DELETE FROM mm_queue WHERE expires<=? OR deadline<=? RETURNING *', now, now)
      .toArray();
    this.sql.exec('DELETE FROM mm_jobs WHERE created<?', now - day);
    this.sql.exec('DELETE FROM mm_limits WHERE window<?', Math.floor(now / minute) - 1);
    return old;
  }
  permit(player: string, now: number, read = false) {
    const w = Math.floor(now / minute);
    return (
      this.sql.exec(
        `INSERT INTO mm_limits VALUES(?,?,1) ON CONFLICT(player) DO UPDATE SET
      window=excluded.window,n=CASE WHEN window=excluded.window THEN n+1 ELSE 1 END
      WHERE window<>excluded.window OR n<?`,
        (read ? 'read:' : 'write:') + player,
        w,
        read ? 60 : 30
      ).rowsWritten > 0
    );
  }
  // Allocation and claim are synchronous SQL sections. Never await a remote
  // table while holding a lock on the directory it must publish back to.
  allocate(now: number, only?: Listing) {
    const changes: Ticket[] = [];
    const waiting = this.sql
      .exec<Ticket>(
        'SELECT * FROM mm_queue WHERE room IS NULL AND due<=? AND expires>? ORDER BY due,seq',
        now,
        now
      )
      .toArray();
    if (!waiting.length) return changes;
    const counts = this.counts(now),
      rooms = only ? [only] : this.listings(now);
    for (const t of waiting) {
      if (only && free(only, counts) <= 0) break;
      const room = pick(rooms, counts, t.player, JSON.parse(t.terms), t.target);
      if (!room) continue;
      t.room = room.id;
      t.deadline = Math.min(t.expires, now + minute);
      this.sql.exec('UPDATE mm_queue SET room=?,deadline=? WHERE id=?', room.id, t.deadline, t.id);
      const c = counts.get(room.id) ?? { held: 0, waiting: 0 };
      c.held++;
      counts.set(room.id, c);
      changes.push(t);
    }
    return changes;
  }
  next(now: number) {
    return this.sql
      .exec<{ due: number | null }>(
        `SELECT min(d) due FROM (
      SELECT min(coalesce(deadline,CASE WHEN due>? THEN due ELSE min(expires,?) END)) d FROM mm_queue
      UNION ALL SELECT min(due) FROM mm_solo
      UNION ALL SELECT min(created+60000) FROM mm_jobs WHERE result IS NULL AND created>?
    )`,
        now,
        now + 15000,
        now - minute
      )
      .one().due;
  }
}
