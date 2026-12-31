import { z } from 'zod';

// Standard paid assumptions. Included units are shared across an account.
// Price is USD per million units except storage (GB-month).
export const rates = {
  emails: [3000, 350],
  requests: [10e6, 0.3],
  cpuMs: [30e6, 0.02],
  objectRequests: [1e6, 0.15],
  durationGBs: [400000, 12.5],
  sqlReads: [25e9, 0.001],
  sqlWrites: [50e6, 1],
  objectReads: [1e6, 0.2],
  objectWrites: [1e6, 1],
  objectDeletes: [1e6, 1],
  d1Reads: [25e9, 0.001],
  d1Writes: [50e6, 1],
  kvReads: [10e6, 0.5],
  kvWrites: [1e6, 5],
  kvLists: [1e6, 5],
  kvDeletes: [1e6, 5],
  queueOps: [1e6, 0.4],
  r2ClassA: [1e6, 4.5],
  r2ClassB: [10e6, 0.36],
  d1GB: [5, 0.75],
  objectSqlGB: [5, 0.2],
  r2GB: [10, 0.015],
  analyticsWrites: [10e6, 0.25],
  analyticsQueries: [1e6, 1],
  logEvents: [20e6, 0.6],
} as const;
export const metrics = Object.keys(rates) as (keyof typeof rates)[];
const value = z.number().finite().nonnegative().max(1e15);
export const policySchema = z
  .object({
    month: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),
    budget: value.nullable(),
    fee: value,
    invoice: value.nullable(),
    netRevenueUSD: z.number().finite().min(-1e9).max(1e9).multipleOf(0.01).nullable().optional(),
    spike: z.number().min(1.1).max(100),
    silenceHours: z.number().int().min(1).max(48),
    notifications: z
      .array(z.enum(['service', 'games', 'wallet', 'budget', 'telemetry', 'recovery']))
      .max(6)
      .optional(),
    overrides: z.record(
      z.enum(metrics as [keyof typeof rates, ...(keyof typeof rates)[]]),
      z.tuple([value, value])
    ),
  })
  .strict();
export type Policy = z.infer<typeof policySchema>;
export const defaults = (month: string): Policy => ({
  month,
  budget: null,
  fee: 5,
  invoice: null,
  spike: 3,
  silenceHours: 3,
  overrides: {},
});
type Counts = Partial<Record<keyof typeof rates, number>>;
export type Meter = {
  day: string;
  collected: number;
  usage: {
    project: Counts;
    account: Counts;
    missing?: string[];
    queries?: {
      name: string;
      count: number;
      rowsRead: number;
      rowsWritten: number;
      queryDurationMs: number;
    }[];
  };
};
export type Hour = {
  hour: number;
  release: string;
  workload: string;
  samples: number;
  calls: number;
  cpu: number;
  errors: number;
  slow: number;
  elapsed: number;
  peak: number;
  updates: number;
};
export type HandDay = {
  day: number;
  format: string;
  hands: number;
  tableMs: number;
  seatMs: number;
};
export type EventDay = { day: number; field: string; tournaments: number; entries: number };

export function price(project: Counts, account: Counts, p: Policy, scale = 1) {
  let marginal = 0,
    shared = 0,
    standalone = 0;
  const lines = metrics.map(metric => {
    const units = project[metric];
    const [included, rate] = p.overrides[metric] ?? rates[metric];
    const storage = metric.endsWith('GB');
    const amount = (n: number) => (Math.max(0, n - included) * rate) / (storage ? 1 : 1e6);
    if (units === undefined) return { metric, included, rate, units: null };
    const projected = units * (storage ? 1 : scale);
    const other = Math.max(0, (account[metric] ?? units) - units);
    const total = projected + other;
    const cost = amount(total) - amount(other);
    const allocation = total ? (amount(total) * projected) / total : 0;
    marginal += cost;
    shared += allocation;
    standalone += amount(projected);
    return {
      metric,
      included,
      rate,
      units,
      other: account[metric] === undefined ? null : other,
      projected,
      remaining: Math.max(0, included - total),
      cost,
      allocation,
      factorToLimit: units && !storage ? Math.max(0, included - other) / units : null,
    };
  });
  return { lines, marginal, allocated: shared + p.fee, standalone: standalone + p.fee, fee: p.fee };
}

const sum = <T>(a: T[], f: (v: T) => number) => a.reduce((n, v) => n + f(v), 0);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const dayMs = 86400000;
// Revenue must belong to the same UTC month and project. Points, chip
// transfers and Cloudflare invoices never provide a revenue figure.
export function playerEconomics(active: number | null, allocated: number | null, policy: Policy) {
  const hosting = policy.invoice ?? allocated;
  const net = policy.netRevenueUSD ?? null;
  const contribution = net !== null && hosting !== null ? net - hosting : null;
  const perPlayer = (n: number | null) => active && n !== null ? n / active : null;
  return {
    activePlayers: active,
    basis: policy.invoice !== null ? 'invoice_share' : allocated !== null ? 'estimate' : 'unavailable',
    hostingUSD: hosting, hostingPerPlayerUSD: perPlayer(hosting),
    netRevenueUSD: net, revenuePerPlayerUSD: perPlayer(net),
    contributionUSD: contribution, contributionPerPlayerUSD: perPlayer(contribution),
    marginPercent: net !== null && net > 0 && contribution !== null ? contribution * 100 / net : null,
  };
}

export function costReport(
  now: number,
  p: Policy,
  meters: Meter[],
  hours: Hour[],
  hands: HandDay[],
  events: EventDay[],
  activePlayers: number | null = null
) {
  const start = Date.parse(p.month + '-01T00:00:00Z');
  const next = new Date(start);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const days = (next.getTime() - start) / dayMs;
  const end = Math.min(now, next.getTime());
  const project: Counts = {},
    account: Counts = {};
  const daily = [];
  const counts = new Map<string, number>();
  const matched = (stamp: number) => stamp >= start && stamp < end;
  const byDay = new Map<number, Hour[]>();
  for (const h of hours) {
    const day = Math.floor(h.hour / 24);
    const rows = byDay.get(day) ?? [];
    rows.push(h);
    byDay.set(day, rows);
  }
  for (let t = start; t < end; t += dayMs) {
    const day = iso(t);
    const meter = meters.find(m => m.day === day);
    const samples = byDay.get(t / dayMs) ?? [];
    const worker = samples.filter(h => !h.workload.startsWith('object.'));
    const api = worker.filter(h => h.workload.startsWith('api.') || h.workload === 'staff.console');
    const observed: Counts = { ...meter?.usage.project };
    if (api.length) observed.requests ??= sum(api, h => h.calls);
    if (worker.length) observed.cpuMs ??= sum(worker, h => h.cpu);
    const tracked = hands.filter(h => h.day === t / dayMs);
    if (!samples.length && !meter && !tracked.length) continue;
    for (const metric of metrics) {
      const v = observed[metric];
      if (v === undefined) continue;
      project[metric] = (project[metric] ?? 0) + v;
      counts.set(metric, (counts.get(metric) ?? 0) + 1);
      const all = meter?.usage.account[metric];
      if (all !== undefined) account[metric] = (account[metric] ?? 0) + all;
    }
    daily.push({
      day,
      source: meter?.collected ? 'Cloudflare' : 'Sample',
      requests: observed.requests ?? null,
      cpuMs: observed.cpuMs ?? null,
      estimatedCalls: api.length ? sum(api, h => h.calls) : null,
      errors: sum(samples, h => h.errors),
      hands: sum(tracked, h => h.hands),
      tournaments: sum(
        events.filter(e => e.day === t / dayMs),
        e => e.tournaments
      ),
    });
  }
  for (const metric of metrics.filter(m => m.endsWith('GB'))) {
    const n = counts.get(metric);
    if (n && project[metric] != null) project[metric]! /= n;
    if (n && account[metric] != null) account[metric]! /= n;
  }
  const base = price(project, account, p);
  // Scale each measured series only across its observed days. Partial days
  // are conservative until the next complete UTC rollup.
  const monthly: Counts = {},
    allMonthly: Counts = {};
  for (const metric of metrics) {
    const n = counts.get(metric);
    if (!n) continue;
    const scale = metric.endsWith('GB') ? 1 : days / n;
    monthly[metric] = project[metric]! * scale;
    if (account[metric] !== undefined) allMonthly[metric] = account[metric]! * scale;
  }
  const forecast = price(monthly, allMonthly, p);
  const tracked = hands.filter(h => matched(h.day * dayMs));
  const completed = events.filter(e => matched(e.day * dayMs));
  const seats = sum(tracked, h => h.seatMs) / 3600000;
  const tables = sum(tracked, h => h.tableMs) / 3600000;
  const cash = sum(
    tracked.filter(h => h.format === 'cash'),
    h => h.hands
  );
  const tournaments = sum(completed, h => h.tournaments);
  const occupied = tracked.length ? new Set(tracked.map(h => h.day)).size : 0;
  const concurrent = occupied ? seats / (occupied * 24) : 0;
  const scenarios = [100, 1000, 10000].map(players => {
    if (!concurrent || !Object.keys(project).length) return { players, usd: null };
    const model = price(monthly, allMonthly, p, players / concurrent);
    const first = model.lines
      .filter(l => l.factorToLimit != null)
      .sort((a, b) => a.factorToLimit! - b.factorToLimit!)[0];
    return { players, usd: model.allocated, firstLimit: first?.metric ?? null };
  });
  const measured = Object.keys(project).length > 0;
  const activeScenarios=[100,500,1000,10000].map(players=>({
    players,usd:activePlayers && measured?price(monthly,allMonthly,p,players/activePlayers).allocated:null
  }));
  const units = Object.entries({
    thousandCashHands: cash / 1000,
    occupiedPlayerHour: seats,
    activeTableHour: tables,
    tournament: tournaments,
    activePlayer: activePlayers ?? 0,
    completedHand: sum(tracked, h => h.hands),
  }).map(([unit, n]) => ({
    unit,
    quantity: n,
    marginal: n && measured ? base.marginal / n : null,
    allocated: n && measured ? base.allocated / n : null,
  }));
  const workloads = new Map<string, Hour>();
  for (const row of hours.filter(h => matched(h.hour * 3600000))) {
    const key = row.release + ':' + row.workload;
    const previous = workloads.get(key);
    if (!previous) {
      workloads.set(key, { ...row });
      continue;
    }
    for (const k of ['calls', 'errors', 'samples', 'cpu', 'elapsed', 'slow', 'updates'] as const)
      previous[k] += row[k];
    previous.peak = Math.max(row.peak, previous.peak);
  }
  const byCpu = [...workloads.values()].sort((a, b) => b.cpu - a.cpu);
  const builds = new Map<
    string,
    {
      release: string;
      samples: number;
      calls: number;
      cpu: number;
      elapsed: number;
      errors: number;
      slow: number;
      last: number;
    }
  >();
  const drivers = new Map<string, number>();
  for (const row of hours) {
    const item = builds.get(row.release) ?? {
      release: row.release,
      samples: 0,
      calls: 0,
      cpu: 0,
      elapsed: 0,
      errors: 0,
      slow: 0,
      last: 0,
    };
    for (const k of ['samples', 'calls', 'cpu', 'elapsed', 'errors', 'slow'] as const)
      item[k] += row[k];
    item.last = Math.max(item.last, row.hour);
    builds.set(row.release, item);
    drivers.set(row.workload, (drivers.get(row.workload) ?? 0) + row.cpu);
  }
  const releases = [...builds.values()]
    .sort((a, b) => b.last - a.last)
    .map(x => ({
      ...x,
      cpuPerThousand: x.calls ? (x.cpu * 1000) / x.calls : null,
      meanWall: x.calls ? x.elapsed / x.calls : null,
    }));
  const topCpu = [...drivers].sort((a, b) => b[1] - a[1]).slice(0, 3);
  const topCosts = base.lines
    .filter(l => (l.allocation ?? 0) > 0)
    .sort((a, b) => b.allocation! - a.allocation!)
    .slice(0, 3);
  const first = meters
    .filter(m => m.collected && m.day.startsWith(p.month))
    .sort((a, b) => b.collected - a.collected)[0];
  const weeks = new Map<
    string,
    { week: string; hands: number; tournaments: number; errors: number; calls: number | null }
  >();
  for (const row of daily) {
    const dt = new Date(row.day);
    dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
    const week = iso(dt.getTime());
    const totals = weeks.get(week) ?? { week, hands: 0, tournaments: 0, errors: 0, calls: null };
    totals.hands += row.hands;
    totals.tournaments += row.tournaments;
    totals.errors += row.errors;
    if (row.requests !== null) totals.calls = (totals.calls ?? 0) + row.requests;
    weeks.set(week, totals);
  }
  const queries = meters.flatMap(m => (m.usage.queries ?? []).map(q => ({ day: m.day, ...q })));
  return {
    releases,
    topCpu,
    topCosts,
    activePlayers,
    playerEconomics: playerEconomics(activePlayers, measured ? base.allocated : null, p),
    weeks: [...weeks.values()],
    queries,
    policy: p,
    base,
    forecast: measured ? forecast.allocated : null,
    units,
    scenarios,activeScenarios,
    workloads: byCpu,
    daily,
    events: completed,
    observedDays: daily.length,
    activityDays: occupied,
    hasTournamentWindow: !!tournaments,
    lastProvider: first?.collected ?? null,
    providerGaps: first?.usage.missing ?? [],
    invoiceVariance:
      p.invoice !== null && end === next.getTime() && daily.length === days
        ? base.allocated - p.invoice
        : null,
    unmeasured: base.lines.filter(l => l.units === null).map(l => l.metric),
  };
}
