// A season is a UTC calendar quarter. Leave two days for late settlement
// receipts. Never attribute an old game to a new quarter on retry.
export type Ladder = 'cash' | 'tournament';
export const rules = {
  version: 1,
  baseline: 1000,
  requiredOpponents: 3,
  cash: { required: 10, prior: 20, capBB: 20 },
  tournament: { required: 3, prior: 3 },
  tiers: [
    { name: 'bronze', minimum: 800 },
    { name: 'silver', minimum: 975 },
    { name: 'gold', minimum: 1000 },
    { name: 'platinum', minimum: 1025 },
    { name: 'diamond', minimum: 1050 },
  ],
};
const grace = 48 * 3600000;
export function quarter(ms: number) {
  const d = new Date(ms);
  return d.getUTCFullYear() * 4 + Math.floor(d.getUTCMonth() / 3);
}
export function season(q: number, now: number, launch: number) {
  const year = Math.floor(q / 4),
    month = (q % 4) * 3;
  const startsAt = Date.UTC(year, month, 1),
    endsAt = Date.UTC(year, month + 3, 1);
  return {
    id: year + '-Q' + ((q % 4) + 1),
    startsAt,
    scoringStartsAt: Math.max(launch, startsAt),
    endsAt,
    locksAt: endsAt + grace,
    state: now < endsAt ? 'active' : now < endsAt + grace ? 'settling' : 'final',
  };
}
type Score = {
  player: string;
  games: number;
  points: number;
  opponents: string;
  recent: string;
  finalRank: number | null;
};
type Seat = { id: string; paid: number; award: number };
export type Finish = {
  id: string;
  status: string;
  clubId?: string | undefined;
  finishedAt?: number | undefined;
  entrants: string[];
  finishes: { playerId: string; place: number }[];
};
type SQL = SqlStorage;
export function initializeRankings(sql: SQL, now: number) {
  sql.exec('CREATE TABLE IF NOT EXISTS ranking_start (id INTEGER PRIMARY KEY, started INTEGER)');
  sql.exec('INSERT OR IGNORE INTO ranking_start VALUES(1,?)', now);
  sql.exec(`CREATE TABLE IF NOT EXISTS ranking_scores (
    q INTEGER,ladder TEXT,player TEXT,games INTEGER,points INTEGER,opponents TEXT,recent TEXT,
    finalRank INTEGER,PRIMARY KEY(q,ladder,player))`);
  sql.exec('CREATE TABLE IF NOT EXISTS ranking_optin(q INTEGER,player TEXT,PRIMARY KEY(q,player))');
  sql.exec('CREATE TABLE IF NOT EXISTS ranking_events(event TEXT PRIMARY KEY,q INTEGER)');
  sql.exec('CREATE INDEX IF NOT EXISTS ranked_events_season ON ranking_events(q)');
  sql.exec('CREATE TABLE IF NOT EXISTS ranking_closed(q INTEGER PRIMARY KEY)');
  return sql.exec<{ started: number }>('SELECT started FROM ranking_start WHERE id=1').one()
    .started;
}

export function rating(mode: Ladder, points: number, games: number) {
  return rules.baseline + Math.round(points / (rules[mode].prior + games));
}
export function progress(mode: Ladder, row?: Score) {
  const games = row?.games ?? 0;
  const opponents = row ? (JSON.parse(row.opponents).length as number) : 0;
  const needed = Math.max(0, rules[mode].required - games);
  const remainingOpponents = rules.requiredOpponents - opponents;
  const qualified = !needed && !remainingOpponents;
  const value = rating(mode, row?.points ?? 0, games);
  const tier = qualified ? rules.tiers.filter(t => value >= t.minimum).at(-1)!.name : null;
  return {
    rating: value,
    tier,
    games,
    qualified,
    remainingGames: needed,
    remainingOpponents,
    recentRatings: row ? (JSON.parse(row.recent) as number[]) : [],
  };
}

export class RankingStore {
  readonly launch: number;
  constructor(
    private sql: SQL,
    now = Date.now()
  ) {
    this.launch = initializeRankings(sql, now);
  }
  seasons(now: number) {
    const q = quarter(now);
    return Array.from({ length: Math.min(8, q - quarter(this.launch) + 1) }, (_, i) =>
      season(q - i, now, this.launch)
    );
  }
  private valid(at: number, now: number) {
    return at >= this.launch && at <= now && now < season(quarter(at), now, this.launch).locksAt;
  }
  get(q: number, mode: Ladder, player: string) {
    return this.sql
      .exec<Score>(
        'SELECT * FROM ranking_scores WHERE q=? AND ladder=? AND player=?',
        q,
        mode,
        player
      )
      .toArray()[0];
  }
  private add(q: number, mode: Ladder, player: string, field: string[], delta: number) {
    const old = this.get(q, mode, player),
      games = (old?.games ?? 0) + 1,
      points = (old?.points ?? 0) + delta;
    // Keep only the IDs needed to prove minimum field diversity. Never project them.
    const opponents: string[] = old ? JSON.parse(old.opponents) : [];
    for (const other of field) {
      if (opponents.length >= rules.requiredOpponents) break;
      if (other !== player && !opponents.includes(other)) opponents.push(other);
    }
    const recent: number[] = old ? JSON.parse(old.recent) : [];
    recent.push(rating(mode, points, games));
    this.sql.exec(
      'INSERT OR REPLACE INTO ranking_scores VALUES(?,?,?,?,?,?,?,NULL)',
      q,
      mode,
      player,
      games,
      points,
      JSON.stringify(opponents),
      JSON.stringify(recent.slice(-10))
    );
  }
  // Called only inside the lobby transaction after the room watermark advances.
  cash(at: number, blind: number, seats: Seat[], now = Date.now()) {
    if (!this.valid(at, now) || !Number.isSafeInteger(blind) || blind <= 0 || seats.length < 2)
      return;
    const field = seats.map(s => s.id);
    if (
      new Set(field).size !== field.length ||
      seats.some(s => ![s.award, s.paid].every(n => Number.isSafeInteger(n) && n >= 0))
    )
      return;
    for (const seat of seats) {
      const bb = (seat.award - seat.paid) / blind;
      const points = Math.sign(bb) * Math.round(10 * Math.min(Math.abs(bb), rules.cash.capBB));
      this.add(quarter(at), 'cash', seat.id, field, points);
    }
  }
  tournament(e: Finish, now = Date.now()) {
    const n = e.entrants.length;
    if (
      e.status !== 'completed' ||
      e.clubId ||
      !e.finishedAt ||
      !this.valid(e.finishedAt, now) ||
      n < 2 ||
      e.finishes.length !== n ||
      new Set(e.entrants).size !== n
    )
      return;
    const sorted = [...e.finishes].sort((a, b) => a.place - b.place);
    if (
      new Set(sorted.map(p => p.playerId)).size !== n ||
      sorted.some(p => !e.entrants.includes(p.playerId))
    )
      return;
    // A split elimination shares the midpoint of all occupied places.
    const deltas: number[] = [];
    for (let i = 0; i < n; ) {
      const first = i;
      if (sorted[i]!.place !== i + 1) return;
      while (i < n && sorted[i]!.place === first + 1) i++;
      const points = Math.round((200 * (n - first - i)) / (n - 1));
      while (deltas.length < i) deltas.push(points);
    }
    const q = quarter(e.finishedAt);
    if (!this.sql.exec('INSERT OR IGNORE INTO ranking_events VALUES(?,?)', e.id, q).rowsWritten)
      return;
    sorted.forEach((entry, i) => this.add(q, 'tournament', entry.playerId, e.entrants, deltas[i]!));
  }
  optedIn(q: number, player: string) {
    return !!this.sql
      .exec('SELECT 1 FROM ranking_optin WHERE q=? AND player=?', q, player)
      .toArray().length;
  }
  share(q: number, player: string, visible: boolean) {
    this.sql.exec(
      visible
        ? 'INSERT OR IGNORE INTO ranking_optin VALUES(?,?)'
        : 'DELETE FROM ranking_optin WHERE q=? AND player=?',
      q,
      player
    );
  }
  participants(q: number) {
    return this.sql
      .exec<{ player: string }>('SELECT player FROM ranking_optin WHERE q=?', q)
      .toArray()
      .map(r => r.player);
  }
  closed(q: number) {
    return !!this.sql.exec('SELECT 1 FROM ranking_closed WHERE q=?', q).toArray().length;
  }
  standings(q: number, mode: Ladder, names: Map<string, string>) {
    const locked = this.closed(q);
    const rows = this.sql
      .exec<Score>(
        `SELECT s.* FROM ranking_scores s JOIN ranking_optin o USING(q,player)
      WHERE s.q=? AND s.ladder=? AND games>=? AND json_array_length(opponents)>=?`,
        q,
        mode,
        rules[mode].required,
        rules.requiredOpponents
      )
      .toArray()
      .filter(s => names.has(s.player) && (!locked || s.finalRank !== null))
      .map(s => {
        const { rating, tier, games } = progress(mode, s);
        return {
          playerId: s.player,
          displayName: names.get(s.player)!,
          rating,
          tier,
          games,
          rank: s.finalRank ?? 0,
        };
      })
      .sort((a, b) => b.rating - a.rating || a.playerId.localeCompare(b.playerId));
    let rank = 0;
    if (!locked)
      rows.forEach((s, i) => {
        if (s.rating !== rows[i - 1]?.rating) rank = i + 1;
        s.rank = rank;
      });
    return rows;
  }
  // Caller supplies a synchronous transaction. A later visibility change can
  // hide an archived row but cannot give someone else the winner's place.
  finalize(q: number, now: number, names: Map<string, string>) {
    if (season(q, now, this.launch).state !== 'final' || this.closed(q)) return;
    for (const mode of ['cash', 'tournament'] as const) {
      for (const row of this.standings(q, mode, names)) {
        this.sql.exec(
          'UPDATE ranking_scores SET finalRank=? WHERE q=? AND ladder=? AND player=?',
          row.rank,
          q,
          mode,
          row.playerId
        );
      }
    }
    this.sql.exec('INSERT INTO ranking_closed VALUES(?)', q);
  }
  clean(now: number) {
    const min = quarter(now) - 7;
    for (const table of ['ranking_scores', 'ranking_events', 'ranking_optin', 'ranking_closed']) {
      this.sql.exec('DELETE FROM ' + table + ' WHERE q<?', min);
    }
  }
}
