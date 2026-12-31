import type { LaunchPolicy } from '@primo-poker/persistence';
import type { StaffEnv } from './admin';

const H = 3600000;
const day = 24 * H;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
type Totals = { calls: number; samples: number; errors: number; slow: number };
type Bucket = Totals & { release: string; workload: string };
type Proof = { version: string; verified: number };

export function compare(rows: Bucket[], version: string, baseline: string) {
  const prior = new Map(rows.filter(r => r.release === baseline).map(r => [r.workload, r]));
  const enough = (r: Totals) => r.samples >= 50 && r.calls >= 200;
  const rates = (r: Totals) => ({
    calls: r.calls,
    samples: r.samples,
    errors: r.errors,
    errorRate: r.errors / r.calls,
    slowRate: r.slow / r.calls,
  });
  const workloads = rows
    .filter(r => r.release === version)
    .flatMap(row => {
      const old = prior.get(row.workload);
      if (!old || !enough(old) || !enough(row)) return [];
      const current = rates(row),
        previous = rates(old);
      const errors =
        row.errors >= 5 &&
        current.errorRate >= Math.max(previous.errorRate * 2, previous.errorRate + 0.01);
      const latency = current.slowRate >= Math.max(previous.slowRate * 2, previous.slowRate + 0.1);
      return [{ workload: row.workload, current, previous, errors, latency }];
    });
  const alerts = [];
  if (workloads.some(w => w.errors)) alerts.push('Release error rate increased');
  if (workloads.some(w => w.latency)) alerts.push('Release slow request rate increased');
  return {
    state: workloads.length ? 'compared' : 'insufficient',
    version,
    baseline,
    workloads,
    alerts,
  };
}

// Exclude the rollout hour and unfinished hours. Only compare verified builds,
// and do not mix older deployments of a build into the current window.
export async function regression(db: D1Database, version: string, now: number) {
  const {
    results: [current, prev],
  } = await db
    .prepare('SELECT version,verified FROM launch_proofs ORDER BY seq DESC LIMIT 2')
    .all<Proof>();
  if (
    !current ||
    current.version !== version ||
    current.verified > now ||
    !prev ||
    prev.version === version ||
    prev.verified >= current.verified
  )
    return { state: 'unverified', version, baseline: null, workloads: [], alerts: [] };
  const end = Math.floor(now / H),
    start = Math.floor(current.verified / H);
  if (end > start + 25)
    return { state: 'closed', version, baseline: prev.version, workloads: [], alerts: [] };
  const priorStart = Math.max(start - 24, Math.floor(prev.verified / H) + 1);
  const currentStart = Math.max(start + 1, end - 24);
  const { results } = await db
    .prepare(
      `SELECT release,workload,sum(samples) samples,
      sum(calls) calls,sum(errors) errors,sum(slow) slow FROM ops_hour
    WHERE (workload LIKE 'api.%' OR workload LIKE 'object.%') AND workload NOT LIKE '%.disconnect'
    AND ((release=? AND hour>=? AND hour<?) OR (release=? AND hour>=? AND hour<?))
    GROUP BY release,workload ORDER BY workload`
    )
    .bind(version, currentStart, end, prev.version, priorStart, start)
    .all<Bucket>();
  return compare(results, version, prev.version);
}

export function limit(used: number, cap: number | null) {
  return {
    used,
    cap,
    remaining: cap === null ? null : Math.max(0, cap - used),
    state: cap === null ? 'unlimited' : used >= cap ? 'full' : used >= cap * 0.9 ? 'near' : 'open',
  };
}

export async function capacity(db: D1Database, policy: LaunchPolicy, now: number) {
  const row = await db
    .prepare(
      `SELECT (SELECT count(*) FROM players WHERE created_at>=?) registered,
    count(DISTINCT player) seated FROM launch_seats`
    )
    .bind(date(now))
    .first<{ registered: number; seated: number }>();
  if (!row) throw Error('Capacity counters unavailable');
  return admissionStatus(policy, row.registered, row.seated);
}

export function admissionStatus(policy: LaunchPolicy, registered: number, seated: number) {
  const registrations = limit(registered, policy.registrationsPerDay);
  const players = limit(seated, policy.concurrentPlayers);
  const warnings = [];
  if (registrations.state === 'near' || registrations.state === 'full')
    warnings.push('Daily registration capacity at or above 90%');
  if (players.state === 'near' || players.state === 'full')
    warnings.push('Concurrent player capacity at or above 90%');
  return { registrations, players, warnings };
}

export function spending(forecast: number | null, budget: number | null) {
  const state =
    budget === null
      ? 'unset'
      : forecast === null
        ? 'unknown'
        : forecast > budget
          ? 'over'
          : forecast === budget
            ? 'reached'
            : forecast >= budget * 0.9
              ? 'near'
              : 'within';
  return { forecast, budget, state };
}

type Sample = { created: number; release: string; summary: string; alerts: string };
export async function daily(db: D1Database, now: number) {
  const end = Math.floor(now / day) * 24,
    start = end - 24;
  const [samples, traffic] = await Promise.all([
    db
      .prepare(
        `SELECT created,release,summary,alerts FROM ops_snapshot
      WHERE hour>=? AND hour<? ORDER BY hour DESC`
      )
      .bind(start, end)
      .all<Sample>(),
    db
      .prepare(
        `SELECT count(DISTINCT hour) hours,sum(calls) calls,sum(errors) errors,
      sum(slow) slow,sum(samples) samples FROM ops_hour WHERE hour>=? AND hour<?`
      )
      .bind(start, end)
      .first<Totals & { hours: number }>(),
  ]);
  const entries = samples.results;
  const summaries = entries.map(r => JSON.parse(r.summary));
  const peak = (key: string) => {
    const values = summaries.map(r => r[key]).filter(Number.isFinite);
    return values.length ? Math.max(...values) : null;
  };
  const incidents = new Map<string, number>();
  for (const row of entries)
    for (const alert of new Set<string>(JSON.parse(row.alerts)))
      incidents.set(alert, (incidents.get(alert) ?? 0) + 1);
  return {
    date: date(start * H),
    snapshots: entries.length,
    missingHours: 24 - entries.length,
    builds: [...new Set(entries.map(r => r.release))],
    peakPlayers: peak('online'),
    peakSeats: peak('seats'),
    peakSockets: peak('sockets'),
    forecast: summaries[0]?.forecast ?? null,
    traffic,
    incidents: [...incidents].map(([alert, hours]) => ({ alert, hours })),
  };
}

export async function liveHealth(
  env: StaffEnv,
  policy: LaunchPolicy,
  now: number,
  includeDaily: boolean
) {
  const db = env.DB,
    version = env.VERSION ?? 'test',
    ns = env.LOBBY_COORDINATOR;
  const [live, admission, snapshot, yesterday, budget] = await Promise.all([
    ns
      .get(ns.idFromName('main-lobby'))
      .fetch('https://internal/monitor')
      .then(async res => {
        if (!res.ok) return null;
        const { onlinePlayers, runningTournaments, staleTournaments, handsLastHour } =
          await res.json<Record<string, number>>();
        if (
          ![onlinePlayers, runningTournaments, staleTournaments, handsLastHour].every(
            Number.isFinite
          )
        )
          return null;
        return { onlinePlayers, runningTournaments, staleTournaments, handsLastHour };
      })
      .catch(() => null),
    capacity(db, policy, now),
    db
      .prepare('SELECT created,release,summary,alerts FROM ops_snapshot ORDER BY hour DESC LIMIT 1')
      .first<Sample>(),
    includeDaily ? daily(db, now) : undefined,
    db
      .prepare(
        "SELECT json_extract(settings,'$.budget') budget FROM ops_policy WHERE effective<=? ORDER BY effective DESC LIMIT 1"
      )
      .bind(date(now).slice(0, 7))
      .first<number>('budget'),
  ]);
  const summary = snapshot ? JSON.parse(snapshot.summary) : {};
  const fresh = !!snapshot && snapshot.created <= now && now - snapshot.created <= 90 * 60000;
  const current = fresh && snapshot.release === version;
  const spend = spending(
    fresh && snapshot && date(snapshot.created).slice(0, 7) === date(now).slice(0, 7)
      ? (summary.forecast ?? null)
      : null,
    budget
  );
  return {
    environment: env.ENVIRONMENT,
    version,
    checkedAt: now,
    live,
    admission,
    registration: policy.registration,
    financialFreeze: policy.financialFreeze,
    spend,
    yesterday,
    snapshotAt: snapshot?.created ?? null,
    snapshotBuild: snapshot?.release ?? null,
    fresh,
    current,
    wallet: current ? (summary.walletReady ?? null) : null,
    comparison: current ? (summary.comparison ?? null) : null,
    alerts: snapshot ? JSON.parse(snapshot.alerts) : [],
  };
}
