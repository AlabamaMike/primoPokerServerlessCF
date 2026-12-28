import { sendWallet } from '@primo-poker/persistence';
import {
  costReport,
  defaults,
  policySchema,
  type Hour,
  type Meter,
  type EventDay,
  type HandDay,
} from './costs';
import type { StaffEnv } from './admin';

const H = 3600000;
type Live = {
  onlinePlayers: number;
  runningTournaments: number;
  staleTournaments: number;
  handsLastHour: number;
  lastHandAt: number | null;
};
type Platform = {
  rooms: {
    runningTables: number;
    waitingRooms: number;
    stalledRooms: number;
    activeSeats: number;
    sockets: number;
    spectators: number;
  };
  hands: HandDay[];
  events: EventDay[];
};
type Finance = {
  invalid: number;
  discrepancies: number;
  held: number;
  available: number;
  gross: number;
  flows: Record<string, Record<string, number>>;
};

async function liveData(env: StaffEnv, actor: string) {
  const directory = env.LOBBY_COORDINATOR.get(env.LOBBY_COORDINATOR.idFromName('main-lobby'));
  const wallet = env.WALLET_DO.get(env.WALLET_DO.idFromName('global-wallet'));
  const read = async <T>(res: Promise<Response>) => {
    const response = await res;
    if (!response.ok) throw Error('Unavailable');
    return response.json<T>();
  };
  const [live, platform, chips, pending] = await Promise.all([
    read<Live>(directory.fetch('https://internal/monitor')).catch(() => null),
    read<Platform>(
      directory.fetch('https://internal/staff', {
        method: 'POST',
        body: JSON.stringify({ kind: 'operations' }),
      })
    ).catch(() => null),
    read<{ data: Finance }>(
      sendWallet(
        wallet,
        new Request('https://wallet/wallet/staff', {
          method: 'POST',
          body: JSON.stringify({ actor, id: crypto.randomUUID(), action: 'reconcile' }),
        }),
        env
      )
    ).catch(() => null),
    env.DB.prepare("SELECT count(*) n FROM staff_audit WHERE outcome='pending' AND created<?")
      .bind(Date.now() - 300000)
      .first<number>('n'),
  ]);
  return { live, platform, finance: chips?.data ?? null, pending };
}

export async function report(env: StaffEnv, actor: string, month: string, now = Date.now()) {
  const start = Date.parse(month + '-01T00:00:00Z');
  const to = new Date(start);
  to.setUTCMonth(to.getUTCMonth() + 1);
  const db = env.DB;
  const [data, settings, provider, sampled, recent, snapshots, invoice] = await Promise.all([
    liveData(env, actor),
    db
      .prepare(
        'SELECT effective,settings FROM ops_policy WHERE effective<=? ORDER BY effective DESC LIMIT 1'
      )
      .bind(month)
      .first<{ effective: string; settings: string }>(),
    db
      .prepare('SELECT * FROM ops_meter WHERE day>=? AND day<? ORDER BY day')
      .bind(month + '-01', to.toISOString().slice(0, 10))
      .all<{ day: string; collected: number; usage: string }>(),
    db
      .prepare('SELECT * FROM ops_hour WHERE hour>=? AND hour<? ORDER BY hour')
      .bind(start / H, to.getTime() / H)
      .all<Hour>(),
    db
      .prepare(
        `SELECT hour,sum(calls) calls,sum(errors) errors FROM ops_hour WHERE hour>=? GROUP BY hour ORDER BY hour DESC`
      )
      .bind(Math.floor(now / H) - 25)
      .all<{ hour: number; calls: number; errors: number }>(),
    db
      .prepare('SELECT * FROM ops_snapshot WHERE hour>=? AND hour<? ORDER BY hour DESC LIMIT 744')
      .bind(start / H, to.getTime() / H)
      .all<{ created: number; release: string; summary: string; alerts: string }>(),
    db
      .prepare('SELECT collected,json_extract(months,?) AS summary FROM ops_billing WHERE id=1')
      .bind('$."' + month + '"')
      .first<{ collected: number; summary: string | null }>(),
  ]);
  const policy = settings ? policySchema.parse(JSON.parse(settings.settings)) : defaults(month);
  if (policy.month !== month) {
    policy.month = month;
    policy.invoice = null;
  }
  const meters: Meter[] = provider.results.map(r => ({ ...r, usage: JSON.parse(r.usage) }));
  const costs = costReport(
    now,
    policy,
    meters,
    sampled.results,
    data.platform?.hands ?? [],
    data.platform?.events ?? []
  );
  const alerts: string[] = [];
  const billing = {
    collected: invoice?.collected ?? null,
    stale: !invoice || now - invoice.collected > 36 * H,
    summary: invoice?.summary ? JSON.parse(invoice.summary) : null,
  };
  if (billing.stale) alerts.push('Cloudflare billing missing or stale');
  if (!data.live || !data.platform) alerts.push('Directory unavailable');
  if (!data.finance) alerts.push('Wallet unavailable');
  if (data.live?.staleTournaments) alerts.push('Tournament progression stalled');
  if (data.platform?.rooms.stalledRooms) alerts.push('Check inactive running tables');
  if (data.finance?.discrepancies || data.finance?.invalid)
    alerts.push('Wallet reconciliation mismatch');
  if (data.pending) alerts.push('Wallet operation pending over five minutes');
  const hour = Math.floor(now / H);
  const latest = recent.results[0];
  const prev = recent.results.find(r => r.hour === hour - 1);
  const history = recent.results.filter(r => r.hour < hour - 1);
  if (!latest || hour - latest.hour >= policy.silenceHours)
    alerts.push('Telemetry missing or idle');
  if (recent.results.some(r => r.hour >= hour - 1 && r.errors))
    alerts.push('Runtime errors detected');
  if (
    prev &&
    history.length >= 3 &&
    prev.calls > (policy.spike * history.reduce((s, r) => s + r.calls, 0)) / history.length
  )
    alerts.push('Invocation volume spike');
  if (!costs.lastProvider || now - costs.lastProvider > 36 * H)
    alerts.push('Provider usage missing or stale');
  if (policy.budget !== null && costs.forecast !== null && costs.forecast > policy.budget)
    alerts.push('Projected budget exceeded');
  const trend = snapshots.results.map(r => ({
    created: r.created,
    release: r.release,
    ...JSON.parse(r.summary),
    alerts: JSON.parse(r.alerts),
  }));
  return {
    environment: env.ENVIRONMENT,
    version: env.VERSION ?? 'test',
    checkedAt: now,
    ...data,
    costs: { ...costs, billing },
    alerts,
    trend,
    lastSampleHour: latest?.hour ?? null,
  };
}

export async function capture(env: StaffEnv, now = Date.now()) {
  const hour = Math.floor(now / H);
  const month = new Date(now).toISOString().slice(0, 7);
  const r = await report(env, 'scheduled-reconciliation', month, now);
  const summary = {
    online: r.live?.onlinePlayers,
    hands: r.live?.handsLastHour,
    tables: r.platform?.rooms.runningTables,
    tournaments: r.live?.runningTournaments,
    gross: r.finance?.gross,
    held: r.finance?.held,
    forecast: r.costs.forecast,
  };
  const stmt = env.DB.prepare('INSERT OR REPLACE INTO ops_snapshot VALUES(?,?,?,?,?)').bind(
    hour,
    now,
    r.version,
    JSON.stringify(summary),
    JSON.stringify(r.alerts)
  );
  const batch = [stmt];
  if (hour % 24 === 0)
    for (const table of ['ops_hour', 'ops_snapshot'])
      batch.push(env.DB.prepare('DELETE FROM ' + table + ' WHERE hour<?').bind(hour - 93 * 24));
  await env.DB.batch(batch);
  if (r.alerts.length) console.warn('Operations alerts', r.alerts);
}
