import type { SeasonSchema } from '@primo-poker/shared';
import type { z } from 'zod';

type Season = z.infer<typeof SeasonSchema>;
const day = 86400000;

// Resolve a wall clock from offsets on each side of a possible transition.
// An overlap takes the earlier instant. A gap moves forward by the jump.
function resolver(zone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  function local(ms: number) {
    const p = Object.fromEntries(fmt.formatToParts(ms).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  }
  return (wall: number) => {
    const choices = [wall - day, wall + day].map(t => wall + t - local(t)).sort((a, b) => a - b);
    return choices.find(t => local(t) >= wall)!;
  };
}
export class ScheduleError extends Error {
  constructor(public readonly field: string) {
    super('Invalid date range');
  }
}
export function dates(schedule: Season['schedule'], now?: number) {
  const { firstLocal, endsOn, timeZone, frequency } = schedule;
  const start = new Date(firstLocal + 'Z'),
    last = new Date(endsOn + 'T00:00:00Z');
  if (!Number.isFinite(+start) || start.toISOString().slice(0, firstLocal.length) !== firstLocal)
    throw new ScheduleError('schedule.firstLocal');
  let instant;
  try {
    instant = resolver(timeZone);
  } catch {
    throw new ScheduleError('schedule.timeZone');
  }
  const first = instant(+start);
  if (!Number.isSafeInteger(first) || (now !== undefined && (first <= now || first > now + 366 * day)))
    throw new ScheduleError('schedule.firstLocal');
  if (!Number.isFinite(+last) || last.toISOString().slice(0, 10) !== endsOn ||
      endsOn < firstLocal.slice(0, 10) || +last - +start > 366 * day)
    throw new ScheduleError('schedule.endsOn');
  const starts: number[] = [];
  for (let i = 0; i <= 53; i++) {
    const next = new Date(start);
    if (frequency === 'monthly') {
      next.setUTCMonth(start.getUTCMonth() + i + 1, 0);
      next.setUTCDate(Math.min(next.getUTCDate(), start.getUTCDate()));
    } else next.setUTCDate(start.getUTCDate() + i * (frequency === 'weekly' ? 7 : 14));
    if (next.toISOString().slice(0, 10) > endsOn) break;
    const t = i === 0 ? first : instant(+next);
    if (!Number.isSafeInteger(t)) throw Error('Invalid local time');
    starts.push(t);
  }
  return { starts, ends: instant(+last + day) - 1 };
}

type Finish = { playerId: string; username?: string; place: number; prize: number };
export function score(finishes: Finish[], rules: Season['scoring']) {
  return finishes.map(f => {
    const placePoints = rules.byPlace[f.place - 1] ?? 0;
    const performance = rules.perOpponentBeaten * finishes.filter(r => r.place > f.place).length;
    return {
      ...f,
      participation: rules.participation,
      placePoints,
      performance,
      points: rules.participation + placePoints + performance,
    };
  });
}
export function rankings(results: ReturnType<typeof score>[]) {
  const rows = new Map<
    string,
    {
      playerId: string;
      username?: string | undefined;
      played: number;
      points: number;
      wins: number;
      prizes: number;
    }
  >();
  for (const game of results)
    for (const f of game) {
      const row = rows.get(f.playerId) ?? {
        playerId: f.playerId,
        played: 0,
        points: 0,
        wins: 0,
        prizes: 0,
      };
      row.username = f.username ?? row.username;
      row.played++;
      row.points += f.points;
      row.prizes += f.prize;
      if (f.place === 1) row.wins++;
      rows.set(f.playerId, row);
    }
  return [...rows.values()]
    .sort(
      (a, b) =>
        b.points - a.points ||
        b.wins - a.wins ||
        b.prizes - a.prizes ||
        (a.playerId < b.playerId ? -1 : 1)
    )
    .map((row, i) => ({ ...row, rank: i + 1 }));
}
