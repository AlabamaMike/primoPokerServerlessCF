// A read-only check. Never register players, move chips, or log response bodies.
const assert = require('node:assert/strict');
const { setTimeout: pause } = require('node:timers/promises');

async function checkSecurity(environment) {
  if (!['production', 'staging'].includes(environment)) throw Error('Unknown target');
  const suffix = (environment === 'staging' ? '-staging' : '') + '.alabamamike.workers.dev';
  const staff = 'https://primo-poker-admin' + suffix;
  const player = 'https://primo-poker-server' + suffix;
  const check = async (host, path, status) => {
    const r = await fetch(host + path, {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    await r.body?.cancel();
    assert.equal(r.status, status, 'Unexpected launch boundary response');
    return r.headers;
  };
  const [shell, session, privateRoute] = await Promise.all([
    check(staff, '/', 200),
    check(staff, '/api/admin/me', 401),
    check(player, '/api/players/me', 401),
    check(staff, '/api/wallet', 404),
    check(player, '/api/admin/operations/rehearsal', 404),
  ]);
  assert.match(shell.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(shell.get('x-frame-options'), 'DENY');
  assert.equal(session.get('access-control-allow-origin'), null);
  assert.equal(session.get('cross-origin-resource-policy'), 'same-origin');
  for (const headers of [shell, session, privateRoute]) {
    assert.match(headers.get('cache-control') || '', /no-store/);
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headers.get('referrer-policy'), 'no-referrer');
  }
  console.log('PASS player and staff isolation, browser security and private cache controls');
}

async function probe(base, environment) {
  async function read(path, status = 200) {
    const url = new URL('/api/' + path, base);
    url.searchParams.set('probe', crypto.randomUUID());
    const response = await fetch(url, {
      signal: AbortSignal.timeout(12000),
      cache: 'no-store',
      redirect: 'error',
    });
    assert.equal(response.status, status, path + ' HTTP ' + response.status);
    const { success, data } = await response.json();
    assert.equal(success, status === 200, path + ' unexpected response');
    return data;
  }
  const [health, summary, events] = await Promise.all([
    read('health'),
    read('monitoring/summary'),
    read('tournaments?limit=1'),
    read('notifications', 401),
    read('players/me/hands', 401),
    read('wallet/balance', 401),
    read('admin/players', 404),
  ]);
  assert.equal(health.environment, environment, 'Unexpected Worker environment');
  assert.equal(health.status, 'healthy', 'Unhealthy Worker');
  for (const component of ['database', 'durableObjects', 'sessionStore'])
    assert.equal(health.health[component].status, 'healthy', component + ' is unhealthy');
  assert(Array.isArray(events.tournaments), 'Unexpected tournament response');
  assert(Math.abs(summary.checkedAt - Date.now()) < 120000, 'Stale monitoring response');
  assert.equal(summary.staleTournaments, 0, 'Check the tournament alarm and wallet journal');
  assert.equal(summary.status, 'healthy', 'Directory reports degraded service');
  if (environment !== 'test') await checkSecurity(environment);
  console.log('PASS read-only health and privacy checks', {
    environment,
    version: health.version,
    handsLastHour: summary.handsLastHour,
    runningTournaments: summary.runningTournaments,
    onlinePlayers: summary.onlinePlayers,
  });
}

async function main() {
  for (let attempt = 0; ; attempt++) {
    try {
      await probe('https://primo-poker-server.alabamamike.workers.dev', 'production');
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await pause(15000);
    }
  }
}
module.exports = probe;
if (require.main === module)
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
