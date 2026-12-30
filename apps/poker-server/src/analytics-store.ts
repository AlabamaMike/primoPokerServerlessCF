// Accessible only over the internal directory binding. No hand contents,
// names, chat, individual balances or private cards leave this query.
export const DAY = 86400000;
export function initAnalytics(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS seat_hours(
    hour INTEGER, room TEXT, counters TEXT, PRIMARY KEY(hour,room))`);
}
export function saveSeats(sql: SqlStorage, room: string, counters: { hour: number }) {
  sql.exec(
    `INSERT INTO seat_hours VALUES(?,?,?) ON CONFLICT(hour,room)
    DO UPDATE SET counters=excluded.counters WHERE counters<>excluded.counters`,
    counters.hour,
    room,
    JSON.stringify(counters)
  );
}
const seatFields = [
  'joins',
  'dealt',
  'abandoned',
  'waitMs',
  'occupied',
  'capacity',
  'disconnects',
  'reconnects',
  'connections',
  'autoFolds',
] as const;
type Metric = (typeof seatFields)[number];
export function readSeats(sql: SqlStorage, from: number, to: number) {
  return sql
    .exec<{ day: number } & Record<Metric, number>>(
      `SELECT cast(hour/24 as integer) day,
    ${seatFields.map(k => "sum(json_extract(counters,'$." + k + "')) " + k).join(',')}
    FROM seat_hours WHERE hour>=? AND hour<? GROUP BY day ORDER BY day`,
      from,
      to
    )
    .toArray();
}
export function seatHealth(sql: SqlStorage, hour: number) {
  sql.exec('DELETE FROM seat_hours WHERE hour<?', hour - 93 * 24);
  return readSeats(sql, hour - 1, hour)[0] ?? null;
}
export type Activity = {
  player: string;
  day: number;
  hands: number;
  sessions: number;
  duration: number;
  cash: number;
  tournament: number;
  club: number;
  omaha: number;
};
export function activitySlice(sql: SqlStorage, start: number, end: number, detail: boolean) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end - start > 7)
    throw Error('Invalid slice');
  const lo = start * DAY,
    hi = end * DAY;
  const people = detail
    ? sql
        .exec<Activity>(
          `WITH plays AS (
    SELECT player, played,cast(played/86400000 as integer) day,game,
      lag(played) OVER (PARTITION BY player,cast(played/86400000 as integer) ORDER BY played,game) previous
    FROM dealt WHERE played>=? AND played<?
  ), stats AS (
    SELECT player,day,p.played,previous,coalesce(json_extract(data,'$.durationMs'),0) ms,
      json_extract(data,'$.format') format,json_extract(data,'$.gameType') variant,
      json_extract(data,'$.clubId') IS NOT NULL club FROM plays p JOIN hands h ON h.game=p.game
  )
  SELECT player,day,count(*) hands,sum(previous IS NULL OR played-previous>1800000) sessions,
    sum(CASE WHEN previous IS NULL OR played-previous>1800000 THEN min(ms,played-day*86400000)
      ELSE played-previous END) duration,
    max(format='cash') cash,max(format='tournament') tournament,max(club) club,max(variant='omaha') omaha
    FROM stats GROUP BY day,player LIMIT 12001`,
          lo,
          hi
        )
        .toArray()
    : sql
        .exec<Activity>(
          `SELECT player,cast(played/86400000 as integer) day FROM dealt
      WHERE played>=? AND played<? GROUP BY day,player LIMIT 12001`,
          lo,
          hi
        )
        .toArray();
  if (people.length > 12000) throw new RangeError('Activity slice too large');
  const games = detail
    ? sql
        .exec<{ variant: string; format: string; blind: number; hands: number }>(
          `
    SELECT json_extract(data,'$.gameType') variant,json_extract(data,'$.format') format,
      json_extract(data,'$.bigBlind') blind,count(*) hands
    FROM hands WHERE played>=? AND played<? GROUP BY variant,format,blind`,
          lo,
          hi
        )
        .toArray()
    : [];
  const events = detail
    ? sql
        .exec<{
          format: string;
          events: number;
          entries: number;
          capacity: number;
          completed: number;
          cancelled: number;
        }>(
          `
    SELECT CASE WHEN json_extract(data,'$.seasonId') IS NOT NULL THEN 'league'
      WHEN json_extract(data,'$.startsAt') IS NOT NULL THEN 'scheduled' ELSE 'sit_and_go' END format,
      count(*) events,sum(json_extract(data,'$.registered')) entries,
      sum(json_extract(data,'$.maxPlayers')) capacity,sum(status='completed') completed,
      sum(status='cancelled') cancelled FROM events WHERE created>=? AND created<? GROUP BY format`,
          lo,
          hi
        )
        .toArray()
    : [];
  return { people, games, events, seats: detail ? readSeats(sql, start * 24, end * 24) : [] };
}
export type Slice = ReturnType<typeof activitySlice>;
