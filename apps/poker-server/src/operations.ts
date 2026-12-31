import {betaAlerts,costSpike} from './beta-alerts';
import { mailReport } from './mail-report';
import { capacity, regression, spending } from './ops-health';
import { readLaunch, sendWallet } from '@primo-poker/persistence';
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
  activePlayers?: number;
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
  guard?: {incident:string|null;first:number|null};
  history?: { anomalies: number };
  invalid: number;
  discrepancies: number;
  held: number;
  available: number;
  gross: number;
  flows: Record<string, Record<string, number>>;
};

async function liveData(env: StaffEnv, actor: string, month?: string) {
  const directory = env.LOBBY_COORDINATOR.get(env.LOBBY_COORDINATOR.idFromName('main-lobby'));
  const wallet = env.WALLET_DO.get(env.WALLET_DO.idFromName('global-wallet'));
  const read = async <T>(res: Promise<Response>) => {
    const response = await res;
    if (!response.ok) throw Error('Unavailable');
    return response.json<T>();
  };
  async function reconciliation(){
    const probe=()=>read<{data:Finance}>(sendWallet(wallet,new Request('https://wallet/wallet/staff',{
      method:'POST',body:JSON.stringify({actor,id:crypto.randomUUID(),action:'reconcile'})
    }),env));
    const first=await probe();
    // Only a second, independent signed inspection can confirm the first observation.
    if(actor==='scheduled-reconciliation'&&first.data.guard?.first&&!first.data.guard.incident)
      return probe().catch(()=>first);
    return first;
  }
  const [live, platform, chips, pending] = await Promise.all([
    read<Live>(directory.fetch('https://internal/monitor')).catch(() => null),
    read<Platform>(
      directory.fetch('https://internal/staff', {
        method: 'POST',
        body: JSON.stringify({ kind: 'operations', month }),
      })
    ).catch(() => null),
    reconciliation().catch(() => null),
    env.DB.prepare("SELECT count(*) n FROM staff_audit WHERE outcome='pending' AND created<?")
      .bind(Date.now() - 300000)
      .first<number>('n'),
  ]);
  return { live, platform, finance: chips?.data ?? null, pending };
}

export async function report(
  env: StaffEnv,
  actor: string,
  month: string,
  now = Date.now(),
  scheduled = false
) {
  const start = Date.parse(month + '-01T00:00:00Z');
  const to = new Date(start);
  to.setUTCMonth(to.getUTCMonth() + 1);
  const db = env.DB;
  const [
    data,
    settings,
    provider,
    sampled,
    recent,
    snapshots,
    invoice,
    recovery,
    freshness,
    previous,
    mail,
    inbox,
  ] = await Promise.all([
    liveData(env, actor, scheduled ? undefined : month),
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
    scheduled
      ? Promise.resolve({ results: [] })
      : db
          .prepare(
            "SELECT created,release,json_remove(summary,'$.comparison') summary,alerts FROM ops_snapshot WHERE hour>=? AND hour<? ORDER BY hour DESC LIMIT 744"
          )
          .bind(start / H, to.getTime() / H)
          .all<{ created: number; release: string; summary: string; alerts: string }>(),
    db
      .prepare('SELECT collected,json_extract(months,?) AS summary FROM ops_billing WHERE id=1')
      .bind('$."' + month + '"')
      .first<{ collected: number; summary: string | null }>(),
    db
      .prepare(
        `SELECT max(CASE WHEN verified=1 AND length(bookmark)>0 THEN checked END) checked,
          max(CASE WHEN length(wallet)>0 AND length(directory)>0 THEN objects_checked END) objectsChecked FROM ops_recovery`
      )
      .first<{ checked: number | null; objectsChecked: number | null }>(),
    db
      .prepare('SELECT collected FROM ops_meter ORDER BY day DESC LIMIT 1')
      .first<number>('collected'),
    scheduled
      ? null
      : db
          .prepare('SELECT json_extract(months,?) AS summary FROM ops_billing WHERE id=1')
          .bind('$."' + new Date(start - 1).toISOString().slice(0, 7) + '"')
          .first<{ summary: string | null }>(),
    mailReport(db, start, to.getTime(), now),
    db
      .prepare(
        'SELECT outcome,sum(volume) n FROM inbox_meter WHERE hour>=? AND hour<? GROUP BY outcome ORDER BY outcome'
      )
      .bind(start / H, to.getTime() / H)
      .all<{ outcome: string; n: number }>(),
  ]);
  const policy = settings ? policySchema.parse(JSON.parse(settings.settings)) : defaults(month);
  if (policy.month !== month) {
    policy.month = month;
    policy.invoice = null;
    delete policy.netRevenueUSD;
  }
  const meters: Meter[] = provider.results.map(r => ({ ...r, usage: JSON.parse(r.usage) }));
  // The allowance is shared across the account. Use one count per submitted
  // message and combine daily estimates with the matching provider day.
  const sends = new Map<string, number>();
  for (const row of mail.local)
    if (row.outcome === 'accepted') sends.set(row.day, (sends.get(row.day) ?? 0) + row.volume);
  for (const day of new Set([...sends.keys(), ...mail.daily.map(x => x.day)])) {
    let meter = meters.find(m => m.day === day);
    if (!meter) {
      meter = { day, collected: 0, usage: { project: {}, account: {} } };
      meters.push(meter);
    }
    meter.usage.project.emails = sends.get(day) ?? 0;
    const account = mail.daily.find(m => m.day === day)?.accountSent;
    if (account !== undefined)
      meter.usage.account.emails = Math.max(account, meter.usage.project.emails);
  }
  const costs = costReport(
    now,
    policy,
    meters,
    sampled.results,
    data.platform?.hands ?? [],
    data.platform?.events ?? [],
    data.platform?.activePlayers
  );
  const volumes: Record<string, number> = Object.fromEntries(
    inbox.results.map(r => [r.outcome, r.n])
  );
  const inserted = inbox.results
    .filter(
      r =>
        ![
          'connections',
          'frames',
          'quiet',
          'presence_frames',
          'sync_requests',
          'push_failed',
        ].includes(r.outcome)
    )
    .reduce((n, row) => n + row.n, 0);
  const unitRate = (metric: string) =>
    costs.base.lines.find(line => line.metric === metric)?.rate ?? 0;
  const inboxUsage = {
    volumes,
    inserted,
    insertUSD: (inserted * unitRate('d1Writes')) / 1e6,
    socketUSD:
      (((volumes.connections ?? 0) + (volumes.sync_requests ?? 0) / 20) *
        unitRate('objectRequests')) /
      1e6,
  };
  const alerts: string[] = [];
  if (
    ((await db
      .prepare("SELECT sum(volume) n FROM inbox_meter WHERE hour>=? AND outcome='push_failed'")
      .bind(Math.floor(now / H) - 1)
      .first<number>('n')) ?? 0) >= 3
  )
    alerts.push('Inbox delivery failures');
  if (mail.recentFailures >= 3 || mail.providerFailures >= 3)
    alerts.push('Email delivery failures');
  if (
    mail.accepted &&
    month === new Date(now).toISOString().slice(0, 7) &&
    (mail.collected
      ? now - mail.collected > 36 * H
      : mail.local.some(x => now - x.updated > 36 * H))
  )
    alerts.push('Email analytics stale');
  const billing = {
    collected: invoice?.collected ?? null,
    stale: !invoice || now - invoice.collected > 36 * H,
    previous: previous?.summary ? JSON.parse(previous.summary) : null,
    summary: invoice?.summary ? JSON.parse(invoice.summary) : null,
  };
  if (billing.stale) alerts.push('Cloudflare billing missing or stale');
  if (!data.live || !data.platform) alerts.push('Directory unavailable');
  if (!data.finance) alerts.push('Wallet unavailable');
  if (data.live?.staleTournaments) alerts.push('Tournament progression stalled');
  if (data.platform?.rooms.stalledRooms) alerts.push('Check inactive running tables');
  if (data.finance?.guard?.incident) alerts.push('Wallet safety hold active');
  if (data.finance?.history?.anomalies || (data.finance && data.finance.gross!==data.finance.available+data.finance.held) || data.finance?.discrepancies || data.finance?.invalid)
    alerts.push('Wallet reconciliation mismatch');
  if (data.pending) alerts.push('Wallet operation pending over five minutes');
  const hour = Math.floor(now / H);
  // Read only the previous full UTC hour. Missing telemetry must not prevent
  // financial checks, recovery monitoring or snapshot publication.
  try {
    const directory=env.LOBBY_COORDINATOR.get(env.LOBBY_COORDINATOR.idFromName('main-lobby'));
    const [baseline,auth,response]=await Promise.all([
      db.prepare(`SELECT count(value) samples,avg(value) average FROM
        (SELECT json_extract(summary,'$.forecast') value FROM ops_snapshot WHERE hour>=? AND hour<?)`)
        .bind(Math.max(hour-24,start/H),Math.min(hour,to.getTime()/H)).first<{samples:number;average:number|null}>(),
      db.prepare("SELECT workload,sum(calls) calls FROM ops_hour WHERE hour=? AND workload LIKE 'api.auth.%' GROUP BY workload")
        .bind(hour-1).all<{workload:string;calls:number}>(),
      directory.fetch('https://internal/staff/seat-health',{method:'POST'})
    ]);
    if(costSpike(costs.forecast,baseline,policy.spike))alerts.push('Hosting forecast spike');
    if(!response.ok)throw Error('Seat telemetry unavailable');
    alerts.push(...betaAlerts(auth.results,await response.json<{connections:number;disconnects:number}|null>()));
  }catch{ alerts.push('Beta telemetry unavailable') }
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
  if (!recovery?.checked || recovery.checked > now || now - recovery.checked > 36 * H)
    alerts.push('D1 recovery check missing or stale');
  if (!recovery?.objectsChecked || recovery.objectsChecked > now || now - recovery.objectsChecked > 36 * H)
    alerts.push('Wallet and directory checkpoints missing or stale');
  if (!freshness || now - freshness > 36 * H) alerts.push('Provider usage missing or stale');
  const comparison = await regression(db, env.VERSION ?? 'test', now).catch(() => null);
  if (comparison) alerts.push(...comparison.alerts);
  else alerts.push('Launch telemetry unavailable');
  const budgetState = spending(costs.forecast, policy.budget).state;
  if (budgetState === 'over') alerts.push('Projected budget exceeded');
  if (budgetState === 'reached' || budgetState === 'near') alerts.push('Hosting forecast at or above 90% of budget');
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
    comparison,
    costs: { ...costs, billing, mail, inbox: inboxUsage },
    alerts,
    recovery,
    readiness: {
      wallet: !!data.finance && !data.finance.guard?.incident && data.finance.history?.anomalies === 0 &&
        data.finance.discrepancies === 0 && data.finance.invalid === 0 && data.pending === 0 &&
        data.finance.gross === data.finance.available + data.finance.held,
      games: data.live?.staleTournaments === 0 && data.platform?.rooms.stalledRooms === 0,
      backups: !!recovery?.checked && !!recovery?.objectsChecked &&
        Math.max(recovery.checked, recovery.objectsChecked) <= now &&
        now - Math.min(recovery.checked, recovery.objectsChecked) <= 36 * H,
    },
    trend,
    lastSampleHour: latest?.hour ?? null,
  };
}

export async function capture(env: StaffEnv, now = Date.now()) {
  const hour = Math.floor(now / H);
  const month = new Date(now).toISOString().slice(0, 7);
  await checkpoint(env, now).catch(() => console.warn('Object checkpoint unavailable'));
  const r = await report(env, 'scheduled-reconciliation', month, now, true);
  // Keep the safety heartbeat running even if supplementary evidence is unavailable.
  const admission = await readLaunch(env.DB)
    .then(({policy}) => capacity(env.DB,policy,now)).catch(() => null);
  if (admission) r.alerts.push(...admission.warnings);
  else if (r.comparison) r.alerts.push('Launch telemetry unavailable');
  const summary = {
    comparison: r.comparison,
    walletReady: r.readiness.wallet,
    online: r.live?.onlinePlayers,
    hands: r.live?.handsLastHour,
    tables: r.platform?.rooms.runningTables,
    tournaments: r.live?.runningTournaments,
    gross: r.finance?.gross,
    history: r.finance?.history,
    held: r.finance?.held,
    sockets: r.platform?.rooms.sockets,
    seats: r.platform?.rooms.activeSeats,
    notifications: r.costs.policy.notifications,
    forecast: r.costs.forecast,
  };
  const stmt = env.DB.prepare('INSERT OR REPLACE INTO ops_snapshot VALUES(?,?,?,?,?)').bind(
    hour,
    now,
    r.version,
    JSON.stringify(summary),
    JSON.stringify(r.alerts)
  );
  const batch = [
    stmt,
    env.DB.prepare('DELETE FROM player_inbox WHERE created<?').bind(now - 30 * 24 * H),
    env.DB.prepare('DELETE FROM inbox_announcements WHERE created<?').bind(now - 30 * 24 * H),
    env.DB.prepare('DELETE FROM inbox_limits WHERE window<?').bind(Math.floor(now / 60000) - 60),
    env.DB.prepare('DELETE FROM mail_guard WHERE expires<=?').bind(now),
    env.DB.prepare('DELETE FROM security_codes WHERE expires<=?').bind(now),
    env.DB.prepare('DELETE FROM auth_windows WHERE until_ms<=?').bind(now),
  ];
  if (hour % 24 === 0)
    batch.push(env.DB.prepare("DELETE FROM ops_recovery WHERE day<date('now','-30 days')"));
  if (hour % 24 === 0)
    for (const table of ['ops_hour', 'ops_snapshot', 'mail_events', 'inbox_meter'])
      batch.push(env.DB.prepare('DELETE FROM ' + table + ' WHERE hour<?').bind(hour - 93 * 24));
  if (hour % 24 === 0)
    batch.push(env.DB.prepare("DELETE FROM mail_provider WHERE day<date('now','-13 months')"));
  await env.DB.batch(batch);
  if (r.alerts.length) console.warn('Operations alerts', r.alerts);
}

// The D1 job and the Worker update separate fields of the same daily row.
// These bookmarks represent independent stores, not a distributed transaction.
export async function checkpoint(env: StaffEnv, now: number) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (
    await env.DB.prepare('SELECT objects_checked FROM ops_recovery WHERE day=? AND length(wallet)>0 AND length(directory)>0')
      .bind(day)
      .first<number>('objects_checked')
  )
    return;
  const wallet = env.WALLET_DO.get(env.WALLET_DO.idFromName('global-wallet'));
  const directory = env.LOBBY_COORDINATOR.get(env.LOBBY_COORDINATOR.idFromName('main-lobby'));
  const [w, d] = await Promise.all([
    sendWallet(
      wallet,
      new Request('https://wallet/wallet/staff', {
        method: 'POST',
        body: JSON.stringify({
          actor: 'scheduled-reconciliation',
          id: crypto.randomUUID(),
          action: 'checkpoint',
        }),
      }),
      env
    ),
    directory.fetch('https://internal/staff', {
      method: 'POST',
      body: JSON.stringify({ kind: 'checkpoint' }),
    }),
  ]);
  if (!w.ok || !d.ok) throw Error('Checkpoint rejected');
  const a = (await w.json<{ data: { bookmark: string } }>()).data.bookmark;
  const b = (await d.json<{ bookmark: string }>()).bookmark;
  if (!a || !b) throw Error('No checkpoint');
  await env.DB.prepare(
    `INSERT INTO ops_recovery(day,wallet,directory,objects_checked) VALUES(?,?,?,?)
 ON CONFLICT(day) DO UPDATE SET wallet=excluded.wallet,directory=excluded.directory,objects_checked=excluded.objects_checked`
  )
    .bind(day, a, b, now)
    .run();
}
