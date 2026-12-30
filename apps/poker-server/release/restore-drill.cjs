// Only a freshly created throwaway database may be restored or removed.
// Never accept an input database ID, production data or a caller-supplied name.
module.exports = async function drill(request, base, schema) {
  const start = Date.now();
  const name = 'poker-staging-drill-' + crypto.randomUUID();
  const root = base + '/d1/database';
  const created = await request({ method: 'POST', path: root, body: { name } });
  const id = created.result?.uuid;
  if (!created.success || created.result?.name !== name || !/^[0-9a-f-]{36}$/.test(id ?? ''))
    throw Error('Scratch database unavailable');
  const path = root + '/' + id;
  async function verified() {
    const info = await request({ method: 'GET', path });
    if (!info.success || info.result?.name !== name || info.result?.uuid !== id)
      throw Error('Unexpected drill target');
  }
  const query = async sql => {
    const r = await request({ method: 'POST', path: path + '/query', body: { sql } });
    if (!r.success || !r.result?.[0]?.success) throw Error('Scratch query failed');
    return r.result[0].results;
  };
  try {
    await verified();
    for (const statement of schema) await query(statement);
    await query(
      "INSERT INTO players(id,username,email,password_hash,password_salt) VALUES('one','drill','drill@example.invalid','disabled','disabled')"
    );
    await query(
      "INSERT INTO poker_clubs VALUES('test','Practice','','practice','active',1,1,'one')"
    );
    await query("INSERT INTO club_members VALUES('test','one','owner','active',1)");
    await query("INSERT INTO ops_billing VALUES (1,123,'{}')");
    const bookmark = (await request({ method: 'GET', path: path + '/time_travel/bookmark' })).result
      ?.bookmark;
    if (!bookmark) throw Error('No restore point');
    await query("UPDATE players SET username='changed'");
    await query("DELETE FROM club_members WHERE player='one'");
    await query('UPDATE ops_billing SET collected=456');
    if (
      (
        await query(
          "SELECT collected FROM ops_billing, players WHERE username='changed' AND NOT EXISTS(SELECT 1 FROM club_members)"
        )
      )[0]?.collected !== 456
    )
      throw Error('Write failed');
    await verified();
    const rewind = Date.now();
    const restored = await request({
      method: 'POST',
      path: path + '/time_travel/restore?bookmark=' + encodeURIComponent(bookmark),
    });
    if (!restored.success) throw Error('Restore failed');
    const rows = await query(`SELECT collected FROM ops_billing, club_members m
      JOIN players p ON p.id=m.player JOIN poker_clubs c ON c.id=m.club
      WHERE p.username='drill' AND c.id='test' AND m.role='owner' AND m.state='active'`);
    if (
      rows.length !== 1 ||
      rows[0].collected !== 123 ||
      (await query('PRAGMA foreign_key_check')).length
    )
      throw Error('Recovery mismatch');
    return { restoreMs: Date.now() - rewind, elapsedMs: Date.now() - start };
  } finally {
    await verified();
    if (!(await request({ method: 'DELETE', path })).success) throw Error('Scratch cleanup failed');
  }
};

module.exports.schema = () => {
  const load = file =>
    require('node:fs').readFileSync(__dirname + '/../migrations/' + file, 'utf8');
  const table = (file, name) => {
    const statement = load(file)
      .split(';')
      .find(s => s.trim().startsWith('CREATE TABLE IF NOT EXISTS ' + name + ' ('));
    if (!statement) throw Error('Missing recovery schema');
    return statement;
  };
  // The players table is preceded by schema comments, skip those before matching.
  const players = load('0001_simple_schema.sql').match(
    /CREATE TABLE IF NOT EXISTS players [^;]+;/
  )?.[0];
  if (!players) throw Error('Missing players schema');
  return [
    players,
    table('0020_clubs.sql', 'poker_clubs'),
    table('0020_clubs.sql', 'club_members'),
    load('0014_cloudflare_billing.sql'),
  ];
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
    .exports(request, '/accounts/' + id, module.exports.schema())
    .then(result => console.log('PASS scratch D1 restore and cleanup', result))
    .catch(() => {
      console.error('Check scratch D1 recovery and cleanup');
      process.exitCode = 1;
    });
}
