// Validate automatic point-in-time backups. Never export a database, print
// bookmarks or invoke restore against a live binding from this workflow.
const categories = new Map([
  ['Release error rate increased', 'service'],
  ['Release slow request rate increased', 'service'],
  ['Daily registration capacity at or above 90%', 'service'],
  ['Concurrent player capacity at or above 90%', 'service'],
  ['Hosting forecast at or above 90% of budget', 'budget'],
  ['Launch telemetry unavailable', 'telemetry'],
  ['High sign-in failure rate','service'],
  ['High registration failure rate','service'],
  ['High seated disconnect volume','service'],
  ['Beta telemetry unavailable','telemetry'],
  ['Inbox delivery failures', 'service'],
  ['Email delivery failures', 'service'],
  ['Email analytics stale', 'telemetry'],
  ['Directory unavailable', 'service'],
  ['Wallet unavailable', 'service'],
  ['Runtime errors detected', 'service'],
  ['Tournament progression stalled', 'games'],
  ['Check inactive running tables', 'games'],
  ['Wallet reconciliation mismatch', 'wallet'],
  ['Wallet operation pending over five minutes', 'wallet'],
  ['Projected budget exceeded', 'budget'],
  ['Hosting forecast spike','budget'],
  ['Cloudflare billing missing or stale', 'telemetry'],
  ['Telemetry missing or idle', 'telemetry'],
  ['Invocation volume spike', 'telemetry'],
  ['Provider usage missing or stale', 'telemetry'],
  ['D1 recovery check missing or stale', 'recovery'],
  ['Wallet and directory checkpoints missing or stale', 'recovery'],
]);
function incidents(row, now) {
  if (!row || !Number.isFinite(row.created) || row.created > now || now - row.created > 90 * 60000)
    return ['snapshot'];
  const enabled = JSON.parse(row.summary).notifications;
  return [
    ...new Set(
      JSON.parse(row.alerts)
        .map(x => categories.get(x) ?? 'service')
        .filter(x => !enabled || enabled.includes(x))
    ),
  ];
}
async function inspect(request, stage, now = Date.now()) {
  const binding = async staging => {
    const response = await request(
      '/workers/scripts/primo-poker-server' + (staging ? '-staging' : '') + '/settings'
    );
    const list = response.result.bindings;
    const id = list.find(x => x.type === 'd1' && x.name === 'DB')?.id;
    if (
      !id ||
      list.find(x => x.name === 'ENVIRONMENT')?.text !== (staging ? 'staging' : 'production')
    )
      throw Error('Wrong binding');
    return id;
  };
  const id = await binding(stage);
  if (id === (await binding(!stage))) throw Error('Shared database');
  const path = '/d1/database/' + id;
  async function query(sql, params = []) {
    const r = await request(path + '/query', { sql, params });
    if (!r.success || !r.result?.[0]?.success) throw Error('D1 query failed');
    return r.result[0].results;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  const [previous] = await query('SELECT checked,verified FROM ops_recovery WHERE day=? AND length(bookmark)>0', [day]);
  if (!previous?.verified || !previous.checked || previous.checked > now || now - previous.checked > 86400000) {
    const b = await request(path + '/time_travel/bookmark');
    const bookmark = b.result?.bookmark;
    if (!b.success || typeof bookmark !== 'string' || !bookmark)
      throw Error('No recovery bookmark');
    if ((await query('PRAGMA foreign_key_check')).length) throw Error('Foreign key violation');
    const [record] = await query(
      `INSERT INTO ops_recovery(day,checked,bookmark,verified) VALUES(?,?,?,1)
    ON CONFLICT(day) DO UPDATE SET checked=excluded.checked,bookmark=excluded.bookmark,verified=1 RETURNING checked`,
      [day, now, bookmark]
    );
    if (record?.checked !== now) throw Error('Checkpoint failed');
    console.log('Verified D1 restore point and foreign keys');
  }
  const [row] = await query(
    'SELECT created,alerts,summary FROM ops_snapshot ORDER BY hour DESC LIMIT 1'
  );
  return incidents(row, now);
}
async function main(stage, env) {
  const {
    CLOUDFLARE_ACCOUNT_ID: id,
    CLOUDFLARE_ANALYTICS_API_TOKEN: read,
    CLOUDFLARE_D1_API_TOKEN: db,
  } = env;
  if (!id || !read || !db) throw Error('Missing credentials');
  const alerts = await inspect(async (path, body) => {
    const token = path.startsWith('/d1/') ? db : read;
    const response = await fetch('https://api.cloudflare.com/client/v4/accounts/' + id + path, {
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw Error('Provider unavailable');
    return response.json();
  }, stage);
  // GitHub Actions delivers failed workflow notifications to subscribers.
  // Public logs carry no customer, service health or financial details.
  if (alerts.length) throw Error('Check console');
  console.log('PASS recovery and incident monitor');
}
module.exports = { inspect, incidents };
if (require.main === module) {
  const target = process.argv[2];
  if (!['stage', 'production'].includes(target)) throw Error('Specify stage or production');
  main(target === 'stage', process.env).catch(() => {
    console.error(
      '::error::Open the private Operations console to review alerts and check the recovery job.'
    );
    process.exitCode = 1;
  });
}
