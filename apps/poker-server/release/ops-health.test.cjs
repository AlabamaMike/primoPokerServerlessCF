const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readFileSync } = require('node:fs');
const mod = { exports: {} };
const code = require('esbuild').buildSync({
  entryPoints: ['../src/ops-health.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
});
new Function('module', code.outputFiles[0].text)(mod);
const { compare, regression, spending, capacity, liveHealth, daily } = mod.exports;
const { incidents } = require('./recovery.cjs');
const H = 3600000,
  now = Date.parse('2027-01-01T00:30:00Z'),
  hour = Math.floor(now / H);
const policy = {
  registration: 'open',
  registrationsPerDay: null,
  concurrentPlayers: null,
  financialFreeze: false,
};
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const file of ['0013_operations_telemetry', '0026_launch_review'])
    db.exec(readFileSync('../migrations/' + file + '.sql', 'utf8'));
  db.exec('CREATE TABLE launch_seats(player TEXT); CREATE TABLE players(created_at TEXT)');
  function prepare(sql, args = []) {
    const stmt = db.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      all: async () => ({ results: stmt.all(...args) }),
      first: async key => {
        const row = stmt.get(...args);
        return key ? (row?.[key] ?? null) : (row ?? null);
      },
    };
  }
  const env = {
    VERSION: 'new',
    ENVIRONMENT: 'test',
    DB: { prepare },
    LOBBY_COORDINATOR: {
      idFromName: () => 1,
      get: () => ({
        fetch: async () =>
          Response.json({
            onlinePlayers: 2,
            runningTournaments: 1,
            staleTournaments: 0,
            handsLastHour: 3,
            privateId: 'sensitive',
          }),
      }),
    },
  };
  const proof = (release, h) =>
    db
      .prepare(
        "INSERT INTO launch_proofs(id,version,verified,run,evidence) VALUES(?,?,?,'ci','{}')"
      )
      .run(release + h, release, (hour + h) * H);
  const record = (release, h, errors = 0, slow = 0, work = 'api.wallet') =>
    db
      .prepare('INSERT INTO ops_hour VALUES (?,?,?,100,400,?,0,0,?,0,1)')
      .run(hour + h, release, work, errors, slow);
  const snapshot = (h, summary, alerts = [], release = 'new') =>
    db
      .prepare('INSERT INTO ops_snapshot VALUES(?,?,?,?,?)')
      .run(hour + h, (hour + h) * H, release, JSON.stringify(summary), JSON.stringify(alerts));
  return { db, env, proof, record, snapshot };
}

test('release comparison excludes partial hours, disconnects, unverified rollbacks and unrelated traffic', async t => {
  const { env, proof, record } = setup(t);
  const get = () => regression(env.DB, 'new', now);
  proof('old', -48);
  assert.equal((await get()).state, 'unverified');
  proof('new', -4);
  record('old', -5);
  record('new', -4, 300);
  record('new', 0, 300);
  record('new', -3, 40, 0, 'api.tables');
  for (const version of ['old', 'new'])
    record(
      version,
      version === 'old' ? -6 : -2,
      version === 'old' ? 0 : 20,
      80,
      'api.wallet.disconnect'
    );
  assert.equal((await get()).state, 'insufficient');
  record('new', -1, 8, 50);
  const r = await get();
  assert.equal(r.workloads.length, 1);
  assert.equal(r.workloads[0].current.errors, 8);
  assert.deepEqual(r.alerts, [
    'Release error rate increased',
    'Release slow request rate increased',
  ]);
  assert.equal((await regression(env.DB, 'old', now)).state, 'unverified');
  assert.equal((await regression(env.DB, 'new', now + 22 * H)).state, 'closed');
});
test('sparse or stable traffic does not trigger a release alert', () => {
  const before = {
    release: 'a',
    workload: 'api.wallet',
    samples: 50,
    calls: 300,
    errors: 2,
    slow: 60,
  };
  const next = { ...before, release: 'b' };
  const result = change => compare([before, { ...next, ...change }], 'b', 'a');
  assert.deepEqual(result({}).alerts, []);
  assert.deepEqual(result({ errors: 4, slow: 61 }).alerts, []);
  assert.equal(result({ samples: 49, errors: 9 }).state, 'insufficient');
  assert.equal(result({ calls: 199, errors: 5 }).state, 'insufficient');
});
test('UTC daily summary reports missing hours, unique observed alerts and aggregate data only', async t => {
  const { env, snapshot, record } = setup(t);
  const empty = await daily(env.DB, now);
  assert.equal(empty.peakPlayers, null);
  assert.equal(empty.traffic.calls, null);
  assert.equal(empty.missingHours, 24);
  for (const h of [-25, -24, -1, 0]) {
    snapshot(h, { online: -h, gross: 900, held: 100, privateId: 'sensitive' }, ['A', 'A']);
    record('new', h, 2);
  }
  const day = await daily(env.DB, now);
  assert.equal(day.date, '2026-12-31');
  assert.equal(day.missingHours, 22);
  assert.deepEqual(day.incidents, [{ alert: 'A', hours: 2 }]);
  assert.equal(day.peakPlayers, 24);
  assert.equal(day.traffic.calls, 800);
  assert.equal(day.traffic.errors, 4);
  assert.doesNotMatch(JSON.stringify(day), /gross|held|sensitive/);
});
test('live checks mark missing, stale, wrong-build and future wallet checks unknown', async t => {
  const { env, snapshot, db } = setup(t);
  const get = () => liveHealth(env, policy, now, false);
  assert.equal((await get()).wallet, null);
  for (const [h, build] of [
    [-2, 'new'],
    [0, 'old'],
    [1, 'new'],
  ]) {
    db.exec('DELETE FROM ops_snapshot');
    snapshot(h, { walletReady: true }, [], build);
    assert.equal((await get()).wallet, null);
  }
  db.exec('DELETE FROM ops_snapshot');
  snapshot(0, { walletReady: false, gross: 123, forecast: 93 });
  db.exec(`INSERT INTO ops_policy VALUES('2026-12','{"budget":100}',0)`);
  const fresh = await get();
  assert.equal(fresh.wallet, false);
  assert.equal(fresh.spend.state, 'near');
  assert.doesNotMatch(JSON.stringify(fresh), /sensitive|gross|yesterday/);
  env.LOBBY_COORDINATOR.get = () => ({
    fetch: async () => {
      throw Error('private');
    },
  });
  assert.equal((await get()).live, null);
});
test('admission counts distinct seated players and excludes yesterday’s signups', async t => {
  const { db, env } = setup(t);
  db.exec(
    "INSERT INTO launch_seats VALUES ('a'),('a'),('b');INSERT INTO players VALUES('2026-12-31'),('2027-01-01')"
  );
  assert.equal((await capacity(env.DB, policy, now)).players.state, 'unlimited');
  const capped = await capacity(env.DB, { registrationsPerDay: 1, concurrentPlayers: 1 }, now);
  assert.equal(capped.registrations.used, 1);
  assert.equal(capped.players.used, 2);
  assert.equal(capped.players.remaining, 0);
  assert.equal(capped.warnings.length, 2);
});
test('budget thresholds handle zero and missing estimates and respect incident preferences', () => {
  for (const [forecast, budget, state] of [
    [0, null, 'unset'],
    [null, 100, 'unknown'],
    [89, 100, 'within'],
    [90, 100, 'near'],
    [100, 100, 'reached'],
    [1, 0, 'over'],
  ])
    assert.equal(spending(forecast, budget).state, state);
  const alerts = JSON.stringify([
    'Launch telemetry unavailable',
    'Hosting forecast at or above 90% of budget',
    'Release error rate increased',
  ]);
  const enabled = notifications =>
    incidents({ created: now, alerts, summary: JSON.stringify({ notifications }) }, now);
  assert.deepEqual(enabled(['budget']), ['budget']);
  assert.deepEqual(enabled(['telemetry']), ['telemetry']);
  assert.deepEqual(enabled([]), []);
});
