// Detached from the request path. Never forward request objects, customer
// content, exceptions, headers, query parameters, logs or script identifiers.
const groups = new Set([
  'auth',
  'account',
  'notifications',
  'cases',
  'wallet',
  'friends',
  'profiles',
  'tables',
  'players',
  'lobby',
  'tournaments',
  'leaderboards',
  'monitoring',
  'health',
]);
const objects = new Map([
  ['GameTableDurableObject', 'table'],
  ['WalletManagerDurableObject', 'wallet'],
  ['LobbyDirectory', 'directory'],
  ['ProfileDurableObject', 'profile'],
  ['RateLimitDurableObject', 'limiter'],
  ['CacheDO', 'cache'],
  ['SecureRNGDurableObject', 'rng'],
]);
function workload(trace) {
  const event = trace.event ?? {};
  if (trace.scriptName?.startsWith('primo-poker-admin')) return 'staff.console';
  if (trace.entrypoint === 'StaffService') return 'staff.service';
  const object = objects.get(trace.entrypoint);
  if ('cron' in event) return 'jobs.cron';
  if ('queue' in event) return 'jobs.queue';
  if ('scheduledTime' in event) return 'object.alarm';
  if ('getWebSocketEvent' in event || 'webSocketEvent' in event || 'webSocket' in event)
    return 'object.socket';
  if (object) return 'object.' + object;
  if (!event.request?.url) return 'other';
  const path = new URL(event.request.url).pathname.split('/');
  if (path[1] === 'api' && path[2] === 'admin') return 'staff.service';
  if (event.request.method === 'POST' && path[1] === 'api' && path[2] === 'auth' &&
      ['login','register'].includes(path[3]) && !path.slice(4).join('')) {
    const status = event.response?.status;
    return 'api.auth.' + path[3] + (status >= 200 && status < 300 ? '.success' : '.failure');
  }
  if (path[1] === 'api' && groups.has(path[2])) return 'api.' + path[2];
  return 'api.other';
}
export function aggregate(events, version, weight, random = Math.random) {
  const rows = new Map();
  for (const trace of events) {
    try {
      const disconnect = [
        'canceled',
        'cancelled',
        'clientDisconnected',
        'responseStreamDisconnected',
      ].includes(trace.outcome);
      const error = Number(
        (!disconnect && trace.outcome !== 'ok') || trace.event?.response?.status >= 500
      );
      // Include every error with unit weight to avoid amplifying rare failures.
      const route = workload(trace);
      const w = error || route.startsWith('api.auth.') ? 1 : weight;
      if (w > 1 && random() >= 1 / w) continue;
      const hour = Math.floor((trace.eventTimestamp || Date.now()) / 3600000);
      const group = route + (disconnect ? '.disconnect' : '');
      const key = hour + ':' + group;
      const row = rows.get(key) ?? {
        hour,
        version,
        group,
        samples: 0,
        calls: 0,
        errors: 0,
        cpu: 0,
        elapsed: 0,
        slow: 0,
        peak: 0,
      };
      const ms = Math.max(0, trace.wallTime || 0);
      row.samples++;
      row.calls += w;
      row.errors += error;
      row.cpu += w * Math.max(0, trace.cpuTime || 0);
      row.elapsed += w * ms;
      row.slow += ms > 500 ? w : 0;
      row.peak = Math.max(ms, row.peak);
      rows.set(key, row);
    } catch {
      /* malformed event */
    }
  }
  return [...rows.values()];
}
export default {
  async tail(events, env) {
    const rows = aggregate(events, env.RELEASE, env.ENVIRONMENT === 'production' ? 16 : 4);
    const sql = `INSERT INTO ops_hour VALUES (?,?,?,?,?,?,?,?,?,?,1)
      ON CONFLICT(hour,release,workload) DO UPDATE SET
      samples=samples+excluded.samples,calls=calls+excluded.calls,errors=errors+excluded.errors,
      cpu=cpu+excluded.cpu,elapsed=elapsed+excluded.elapsed,slow=slow+excluded.slow,
      peak=max(peak,excluded.peak),updates=updates+1`;
    for (let i = 0; i < rows.length; i += 40) {
      await env.DB.batch(
        rows
          .slice(i, i + 40)
          .map(r =>
            env.DB.prepare(sql).bind(
              r.hour,
              r.version,
              r.group,
              r.samples,
              r.calls,
              r.errors,
              r.cpu,
              r.elapsed,
              r.slow,
              r.peak
            )
          )
      );
    }
    for (const r of rows.slice(0, 40)) {
      env.ANALYTICS.writeDataPoint({
        indexes: [r.group],
        blobs: ['ops_v1', env.ENVIRONMENT, r.version],
        doubles: [r.samples, r.calls, r.errors, r.cpu, r.elapsed, r.slow, r.peak],
      });
    }
  },
};
