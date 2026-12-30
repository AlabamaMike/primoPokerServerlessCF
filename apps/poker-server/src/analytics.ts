import { DAY, type Slice, type Activity } from './analytics-store';
import type { StaffEnv } from './admin';
export const isoDay = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
export function range(q: URLSearchParams, now: number) {
  const today = Math.floor(now / DAY);
  for (const key of q.keys())
    if (!['from', 'to'].includes(key) || q.getAll(key).length !== 1) return;
  const to = Date.parse(q.get('to') ?? isoDay(today)) / DAY;
  if (
    !Number.isInteger(to) ||
    to < today - 59 ||
    to > today ||
    (q.has('to') && isoDay(to) !== q.get('to'))
  )
    return;
  const from = Date.parse(q.get('from') ?? isoDay(Math.max(to - 13, today - 59))) / DAY;
  if (
    !Number.isInteger(from) ||
    from < today - 59 ||
    from > to ||
    to - from >= 31 ||
    (q.has('from') && isoDay(from) !== q.get('from'))
  )
    return;
  return { from, to };
}
type Signup = { id: string; day: number; cohort: string | null; verified: number };
const ratio = (n: number, d: number) => (d ? n / d : null);
export function summarize(from: number, to: number, slices: Slice[], registered: Signup[]) {
  const activity = new Map<number, Map<string, Activity>>();
  const get = (day: number) => {
    if (!activity.has(day)) activity.set(day, new Map());
    return activity.get(day)!;
  };
  const games = new Map<string, Slice['games'][number]>(),
    events = new Map<string, Slice['events'][number]>();
  for (const part of slices) {
    for (const row of part.people) get(row.day).set(row.player, row);
    for (const row of part.games) {
      const key = JSON.stringify([row.variant, row.format, row.blind]);
      games.set(key, { ...row, hands: (games.get(key)?.hands ?? 0) + row.hands });
    }
    for (const row of part.events) {
      const v = events.get(row.format) ?? {
        format: row.format,
        events: 0,
        entries: 0,
        capacity: 0,
        completed: 0,
        cancelled: 0,
      };
      for (const key of ['events', 'entries', 'capacity', 'completed', 'cancelled'] as const)
        v[key] += row[key];
      events.set(row.format, v);
    }
  }
  const signups = new Map(registered.map(row => [row.id, row]));
  const recent = new Map<string, number>();
  const daily = [];
  let sessions = 0,
    duration = 0,
    seats = 0;
  // Compute rolling distinct players, including the lookback before the filter.
  for (let day = from - 29; day <= to; day++) {
    const today = get(day);
    for (const id of today.keys()) recent.set(id, day);
    if (day < from) continue;
    let week = 0,
      newPlayers = 0,
      plays = 0;
    for (const [id, last] of recent) {
      if (last < day - 29) recent.delete(id);
      if (last >= day - 6) week++;
    }
    for (const r of today.values()) {
      if (signups.get(r.player)?.day === day) newPlayers++;
      sessions += r.sessions;
      duration += r.duration;
      plays += r.hands;
    }
    seats += plays;
    daily.push({
      day: isoDay(day),
      registered: registered.filter(r => r.day === day).length,
      dau: today.size,
      wau: week,
      mau: recent.size,
      newPlayers,
      returning: today.size - newPlayers,
      seatHands: plays,
    });
  }
  function players(first: number, last: number) {
    const out = new Set<string>();
    for (let d = first; d <= last; d++) for (const id of get(d).keys()) out.add(id);
    return out;
  }
  const active = players(from, to),
    prior = players(to - 13, to - 7),
    week = players(to - 6, to);
  const inactive = [...prior].filter(id => !week.has(id)).length;
  const groups = new Map<string | null, Signup[]>();
  for (const row of registered) {
    if (!groups.has(row.cohort)) groups.set(row.cohort, []);
    groups.get(row.cohort)!.push(row);
  }
  function adoption(rows: Signup[]) {
    let converted = 0,
      cash = 0,
      club = 0,
      omaha = 0,
      tournament = 0;
    for (const row of rows) {
      let played = false,
        c = false,
        l = false,
        o = false,
        t = false;
      for (let day = row.day; day <= to; day++) {
        const a = get(day).get(row.id);
        if (!a) continue;
        played = true;
        c ||= !!a.cash;
        l ||= !!a.club;
        o ||= !!a.omaha;
        t ||= !!a.tournament;
      }
      if (played) converted++;
      if (c) cash++;
      if (l) club++;
      if (o) omaha++;
      if (t) tournament++;
    }
    const retention = [1, 7, 30].map(day => {
      let eligible = 0,
        retained = 0;
      for (const row of rows)
        if (row.day + day <= to) {
          eligible++;
          if (get(row.day + day).has(row.id)) retained++;
        }
      return { day, eligible, retained, rate: ratio(retained, eligible) };
    });
    return {
      registered: rows.length,
      verified: rows.filter(row => row.verified).length,
      converted,
      conversion: ratio(converted, rows.length),
      cash,
      club,
      omaha,
      tournament,
      retention,
    };
  }
  const seatRows = slices.flatMap(s => s.seats);
  const totals = {
    joins: 0,
    dealt: 0,
    abandoned: 0,
    waitMs: 0,
    occupied: 0,
    capacity: 0,
    disconnects: 0,
    reconnects: 0,
    connections: 0,
    autoFolds: 0,
  };
  for (const row of seatRows)
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += row[key];
  return {
    daily,
    active: active.size,
    priorWeek: prior.size,
    inactive,
    inactivityRate: ratio(inactive, prior.size),
    sessions,
    averageSessionMs: ratio(duration, sessions),
    handsPerSession: ratio(seats, sessions),
    funnel: adoption(registered),
    cohorts: [...groups].map(([cohort, rows]) => ({ cohort, ...adoption(rows) })),
    games: [...games.values()].sort((a, b) => b.hands - a.hands).slice(0, 50),
    tournaments: [...events.values()].map(r => ({
      ...r,
      fill: ratio(r.entries, r.capacity),
      completion: ratio(r.completed, r.completed + r.cancelled),
    })),
    seats: seatRows.length
      ? {
          ...totals,
          avgWaitMs: ratio(totals.waitMs, totals.dealt),
          occupancy: ratio(totals.occupied, totals.capacity),
          abandonment: ratio(totals.abandoned, totals.abandoned + totals.dealt),
        }
      : null,
  };
}
export async function analytics(env: StaffEnv, from: number, to: number, now: number) {
  const db = env.DB,
    stop = to + 1;
  const ns = env.LOBBY_COORDINATOR,
    dir = ns.get(ns.idFromName('main-lobby'));
  const slices: Slice[] = [];
  // Bound synchronous work on the shared directory. Yield to play between slices.
  async function read(start: number, end: number, detail: boolean) {
    const res = await dir.fetch('https://internal/staff/analytics', {
      method: 'POST',
      body: JSON.stringify({ start, end, detail }),
    });
    if (res.status === 413 && end - start > 1) {
      const mid = Math.floor((start + end) / 2);
      await read(start, mid, detail);
      await read(mid, end, detail);
      return;
    }
    if (!res.ok) throw Error('Analytics unavailable');
    slices.push(await res.json<Slice>());
  }
  for (let d = from - 29; d < from; d += 7) await read(d, Math.min(d + 7, from), false);
  for (let d = from; d < stop; d += 7) await read(d, Math.min(d + 7, stop), true);
  const [signups, releases, feedback] = await Promise.all([
    db
      .prepare(
        `SELECT p.id,cast(unixepoch(p.created_at)/86400 as integer) day,i.cohort,coalesce(s.verified_email=p.email,0) verified
      FROM players p LEFT JOIN player_security s ON p.id=s.player LEFT JOIN launch_redemptions r ON p.id=r.player LEFT JOIN launch_invites i ON r.invite=i.id
      WHERE p.created_at>=? AND p.created_at<? ORDER BY p.created_at,p.id LIMIT 20001`
      )
      .bind(isoDay(from), isoDay(stop))
      .all<Signup>(),
    db
      .prepare(
        `SELECT release,sum(calls) calls,sum(errors) errors,sum(slow) slow,sum(elapsed)/nullif(sum(calls),0) wallMs,
      sum(cpu)/nullif(sum(calls),0) cpuMs,sum(samples) samples,
      sum(CASE WHEN workload='api.auth.register.success' THEN calls ELSE 0 END) registrations,
      sum(CASE WHEN workload='api.auth.register.failure' THEN calls ELSE 0 END) registrationFailures,
      sum(CASE WHEN workload='api.auth.login.success' THEN calls ELSE 0 END) logins,
      sum(CASE WHEN workload='api.auth.login.failure' THEN calls ELSE 0 END) loginFailures
      FROM ops_hour WHERE hour>=? AND hour<? GROUP BY release ORDER BY max(hour) DESC`
      )
      .bind(from * 24, stop * 24)
      .all(),
    db
      .prepare(
        `SELECT release,category,area,count(*) reports,count(rating) rated,avg(rating) rating
      FROM beta_feedback WHERE created>=? AND created<? GROUP BY release,category,area ORDER BY reports DESC`
      )
      .bind(from * DAY, stop * DAY)
      .all(),
  ]);
  if (signups.results.length > 20000) throw Error('Narrow the signup window');
  return {
    from: isoDay(from),
    to: isoDay(to),
    checkedAt: now,
    partial: to === Math.floor(now / DAY),
    version: env.VERSION ?? 'local',
    ...summarize(from, to, slices, signups.results),
    releases: releases.results,
    feedback: feedback.results,
  };
}
