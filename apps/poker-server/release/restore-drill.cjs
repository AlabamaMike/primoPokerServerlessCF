// Only a freshly created throwaway database may be restored or removed.
// Never accept an input database ID, production data or a caller-supplied name.
module.exports = async function drill(request, base, ddl) {
  const name = 'poker-staging-drill-' + crypto.randomUUID();
  const root = base + '/d1/database';
  const created = await request({ method: 'POST', path: root, body: { name } });
  const id = created.result?.uuid;
  if (!created.success || created.result?.name !== name || !id)
    throw Error('Scratch database unavailable');
  const path = root + '/' + id;
  async function verified() {
    const info = await request({ method: 'GET', path });
    if (info.result?.name !== name || info.result?.uuid !== id)
      throw Error('Unexpected drill target');
  }
  const query = async sql => {
    const r = await request({ method: 'POST', path: path + '/query', body: { sql } });
    if (!r.success || !r.result?.[0]?.success) throw Error('Scratch query failed');
    return r.result[0].results;
  };
  try {
    await verified();
    await query(ddl);
    await query("INSERT INTO ops_billing VALUES (1,123,'{}')");
    const bookmark = (await request({ method: 'GET', path: path + '/time_travel/bookmark' })).result
      ?.bookmark;
    if (!bookmark) throw Error('No restore point');
    await query('UPDATE ops_billing SET collected=456');
    if ((await query('SELECT collected FROM ops_billing'))[0]?.collected !== 456)
      throw Error('Write failed');
    await verified();
    const restored = await request({
      method: 'POST',
      path: path + '/time_travel/restore?bookmark=' + encodeURIComponent(bookmark),
    });
    if (!restored.success) throw Error('Restore failed');
    const rows = await query('SELECT collected FROM ops_billing');
    if (
      rows.length !== 1 ||
      rows[0].collected !== 123 ||
      (await query('PRAGMA foreign_key_check')).length
    )
      throw Error('Recovery mismatch');
    return true;
  } finally {
    await verified();
    if (!(await request({ method: 'DELETE', path })).success) throw Error('Scratch cleanup failed');
  }
};

if (require.main === module) {
  const { CLOUDFLARE_D1_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: id } = process.env;
  if (!id || !token) throw Error('Missing D1 credentials');
  const request = async ({ path, method, body }) => {
    const response = await fetch('https://api.cloudflare.com/client/v4' + path, {
      method,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw Error('Provider request failed');
    return response.json();
  };
  module
    .exports(
      request,
      '/accounts/' + id,
      require('node:fs').readFileSync(
        __dirname + '/../migrations/0014_cloudflare_billing.sql',
        'utf8'
      )
    )
    .then(() => console.log('PASS scratch D1 restore and cleanup'))
    .catch(() => {
      console.error('Check scratch D1 recovery and cleanup');
      process.exitCode = 1;
    });
}
