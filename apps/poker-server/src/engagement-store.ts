// UTC dates are integers in storage. Monday is day 4 relative to the Unix epoch.
export const DAY = 86400000;
export const monday = (day: number) => day - ((day + 3) % 7);
export type ActivityDay = { day: number; hands: number; last: number };

export function initializeEngagement(sql: SqlStorage) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS engagement_limits (player TEXT PRIMARY KEY, window INTEGER, calls INTEGER)'
  );
  sql.exec('CREATE INDEX IF NOT EXISTS engagement_window ON engagement_limits(window)');
}

export function permit(sql: SqlStorage, player: string, now: number) {
  const window = Math.floor(now / 60000);
  sql.exec('DELETE FROM engagement_limits WHERE window<?', window - 1);
  return (
    sql.exec(
      `INSERT INTO engagement_limits VALUES(?,?,1) ON CONFLICT(player) DO UPDATE SET
    calls=CASE WHEN window=excluded.window THEN calls+1 ELSE 1 END, window=excluded.window
    WHERE window<>excluded.window OR calls<30`,
      player,
      window
    ).rowsWritten > 0
  );
}

// The indexed, deduplicated deal receipts cover cash, tournaments and club games.
// No need to read hand JSON, private cards, opponents, stakes or winnings.
export function daysFor(sql: SqlStorage, player: string, start: number, end: number) {
  return sql
    .exec<ActivityDay>(
      `SELECT CAST(played/86400000 AS INTEGER) day, count(*) hands, max(played) last
    FROM dealt WHERE player=? AND played>=? AND played<? GROUP BY day ORDER BY day`,
      player,
      start * DAY,
      end
    )
    .toArray();
}

export function period(days: ActivityDay[], start: number, end: number) {
  const dates = days.filter(d => d.day >= start && d.day < end);
  return {
    startsAt: start * DAY,
    endsAt: end * DAY,
    activeDays: dates.length,
    hands: dates.reduce((sum, d) => sum + d.hands, 0),
  };
}

export function board(days: ActivityDay[], now: number, goalDays: number | null) {
  const today = Math.floor(now / DAY),
    week = monday(today);
  const current = period(days, week, week + 7),
    previous = period(days, week - 7, week);
  const byDay = new Map(days.map(d => [d.day, d.hands]));
  const calendar = Array.from({ length: 28 }, (_, i) => {
    const day = today - 27 + i;
    return { startsAt: day * DAY, hands: byDay.get(day) ?? 0 };
  });
  let run = 0,
    best = 0,
    currentStreak = 0;
  for (const [i, d] of calendar.entries()) {
    run = d.hands ? run + 1 : 0;
    best = Math.max(best, run);
    // A player can still play today. Never break a streak before midnight.
    if (i === 26 || (i === 27 && d.hands)) currentStreak = run;
  }
  const last = days.at(-1);
  const goal =
    goalDays === null
      ? null
      : {
          days: goalDays,
          remaining: Math.max(0, goalDays - current.activeDays),
          met: current.activeDays >= goalDays,
        };
  const recent = period(days, today - 27, today + 1);
  return {
    serverTime: now,
    calendar,
    currentWeek: current,
    previousWeek: previous,
    recent,
    streak: { currentDays: currentStreak, bestDays: best },
    goal,
    lastHandAt: last?.last ?? null,
    suggestion: !last
      ? 'explore_tables'
      : last.day <= today - 7
        ? 'review_history'
        : goal?.met
          ? 'review_challenges'
          : goal
            ? 'view_goal'
            : 'set_goal',
  };
}
