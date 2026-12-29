import { accumulate, buildReport, dayMs, type Day, type ReportQuery } from './player-statistics';

type Saved = { bucket: number; seen: number; played: number; game: string; data: string };
export function initializeStatistics(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS player_daily_v1 (
   player TEXT NOT NULL, bucket INTEGER NOT NULL, seen INTEGER NOT NULL,
   played INTEGER NOT NULL, game TEXT NOT NULL, data TEXT NOT NULL,
   PRIMARY KEY(player,bucket))`);
  sql.exec('CREATE INDEX IF NOT EXISTS daily_expiry ON player_daily_v1(bucket)');
}
export function expireStatistics(sql: SqlStorage, now: number) {
  const cutoff = Math.floor(now / dayMs) - 89;
  if (sql.exec('SELECT 1 FROM player_daily_v1 WHERE bucket<? LIMIT 1', cutoff).toArray().length)
    sql.exec('DELETE FROM player_daily_v1 WHERE bucket<?', cutoff);
}

// Within retention, receipts are immutable. Use the same indexed order as
// history, including its game-id tie breaker for hands on the same millisecond.
// Check the cached prefix before appending. Delayed receipts rebuild just one day.
function extend(
  sql: SqlStorage,
  player: string,
  bucket: number,
  n: number,
  prior: Saved | undefined,
  budget: number
) {
  const start = bucket * dayMs;
  let valid = prior && prior.seen < n;
  if (valid && prior) {
    const prefix = sql
      .exec<{ n: number }>(
        `SELECT count(*) n FROM dealt WHERE player=? AND played>=?
    AND (played,game)<=(?,?)`,
        player,
        start,
        prior.played,
        prior.game
      )
      .toArray()[0]!;
    valid = prefix.n === prior.seen;
  }
  const saved: Saved =
    valid && prior ? prior : { bucket, seen: 0, played: start, game: '', data: '{}' };
  const day: Day = JSON.parse(saved.data);
  const size = Math.min(budget, n - saved.seen);
  const rows = sql.exec<{ played: number; game: string; data: string }>(
    `SELECT d.played,d.game,h.data
    FROM dealt d JOIN hands h ON h.game=d.game WHERE d.player=? AND d.played>=? AND d.played<?
    AND (d.played,d.game)>(?,?) ORDER BY d.played,d.game LIMIT ?`,
    player,
    start,
    start + dayMs,
    saved.played,
    saved.game,
    size
  );
  let read = 0;
  for (const row of rows) {
    accumulate(day, JSON.parse(row.data), player);
    saved.played = row.played;
    saved.game = row.game;
    read++;
  }
  if (read !== size) throw Error('Incomplete player history');
  saved.seen += read;
  sql.exec(
    'INSERT OR REPLACE INTO player_daily_v1 VALUES(?,?,?,?,?,?)',
    player,
    bucket,
    saved.seen,
    saved.played,
    saved.game,
    JSON.stringify(day)
  );
  return { day, read, complete: saved.seen === n };
}

// Runs inside a synchronous transaction. Bound parsing work so one large
// history cannot monopolize the lobby. Only complete reports are returned.
export function statisticsBatch(sql: SqlStorage, q: ReportQuery, budget = 500) {
  const counts = sql
    .exec<{ bucket: number; n: number }>(
      `SELECT CAST(played/86400000 AS INTEGER) bucket,count(*) n
    FROM dealt WHERE player=? AND played>=? AND played<? GROUP BY bucket ORDER BY bucket`,
      q.player,
      q.start * dayMs,
      (q.end + 1) * dayMs
    )
    .toArray();
  const cached = new Map<number, Saved>();
  for (const row of sql.exec<Saved>(
    'SELECT bucket,seen,played,game,data FROM player_daily_v1 WHERE player=? AND bucket BETWEEN ? AND ?',
    q.player,
    q.start,
    q.end
  )) {
    cached.set(row.bucket, row);
  }
  const days = new Map<number, Day>();
  for (const { bucket, n } of counts) {
    const prior = cached.get(bucket);
    if (prior?.seen === n) {
      days.set(bucket, JSON.parse(prior.data));
      continue;
    }
    if (!budget) return null;
    const result = extend(sql, q.player, bucket, n, prior, budget);
    if (!result.complete) return null;
    days.set(bucket, result.day);
    budget -= result.read;
  }
  return buildReport(q, days);
}
