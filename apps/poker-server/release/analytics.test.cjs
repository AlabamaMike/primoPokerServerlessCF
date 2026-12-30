const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
function load(file) {
  const mod = { exports: {} };
  const js = buildSync({
    entryPoints: ['../src/' + file + '.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    alias: { zod: require.resolve('zod/v3') },
  }).outputFiles[0].text;
  new Function('module', 'require', js)(mod, require);
  return mod.exports;
}
const { range, summarize } = load('analytics');
const { initAnalytics, saveSeats, readSeats, activitySlice, seatHealth, DAY } =
  load('analytics-store');
const { betaAlerts } = load('beta-alerts');
const start = Date.parse('2026-11-01') / DAY;
test('analytics windows reject duplicate, invalid, unretained and unbounded dates', () => {
  const parse = q => range(new URLSearchParams(q), start * DAY);
  assert.deepEqual(parse(''), { from: start - 13, to: start });
  assert.deepEqual(parse('from=2026-10-02&to=2026-11-01'), { from: start - 30, to: start });
  for (const q of [
    'from=2026-10-01',
    'to=2026-11-02',
    'from=2026-09-31',
    'to=2026-00-01',
    'to=2026-10-30&to=2026-10-31',
    'from=2026-11-01&to=2026-10-31',
    'to=2026-08-31',
    'name=all',
  ])
    assert.equal(parse(q), undefined);
});
function storage() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (stmt, ...args) => ({
      toArray: (
        rows => () =>
          rows
      )(db.prepare(stmt).all(...args)),
    }),
  };
  db.exec(
    'CREATE TABLE dealt(player,played,game);CREATE TABLE hands(game PRIMARY KEY,played,data);CREATE TABLE events(created,status,data)'
  );
  initAnalytics(sql);
  return { db, sql };
}
test('registration cohorts use exact return days, rolling lookback and per-player session gaps without leaking records', () => {
  const { sql, db } = storage();
  let i = 0;
  function play(who, offset, min) {
    const time = (start + offset) * DAY + 60000 * min,
      game = String(++i);
    db.prepare('insert into hands values(?,?,?)').run(
      game,
      time,
      JSON.stringify({
        durationMs: 10000,
        format: 'cash',
        gameType: 'omaha',
        bigBlind: 10,
        clubId: 'secret',
        cards: ['private'],
      })
    );
    db.prepare('insert into dealt values(?,?,?)').run(who, time, game);
  }
  play('legacy', -1, 1);
  play('alpha', 0, 1);
  play('alpha', 0, 31);
  play('alpha', 0, 62);
  for (const d of [1, 7, 30]) play('alpha', d, 3);
  play('gone', 20, 1);
  play('recent', 30, 1);
  db.prepare('insert into events values(?,?,?)').run(
    start * DAY,
    'completed',
    JSON.stringify({ startsAt: 1, maxPlayers: 10, registered: 7 })
  );
  const slices = [activitySlice(sql, start - 1, start, false)];
  for (let d = 0; d <= 30; d += 7)
    slices.push(activitySlice(sql, start + d, start + Math.min(d + 7, 31), true));
  assert.equal(slices[1].people[0].duration, 1820000);
  assert.equal(slices[1].people[0].sessions, 2);
  const data = summarize(start, start + 30, slices, [
    { id: 'alpha', day: start, cohort: 'beta' },
    { id: 'never', day: start, cohort: 'beta' },
    { id: 'recent', day: start + 30, cohort: null },
  ]);
  assert.deepEqual(
    data.funnel.retention.map(x => [x.day, x.eligible, x.retained, x.rate]),
    [
      [1, 2, 1, 0.5],
      [7, 2, 1, 0.5],
      [30, 2, 1, 0.5],
    ]
  );
  assert.equal(data.active, 3);
  assert.equal(data.daily[0].mau, 2);
  assert.equal(data.daily.at(-1).wau, 2);
  assert.equal(data.daily.at(-1).mau, 3);
  assert.equal(data.daily.at(-1).returning, 1);
  assert.equal(data.inactivityRate, 1);
  assert.equal(data.cohorts[0].omaha, 1);
  assert.equal(data.cohorts[0].club, 1);
  assert.equal(data.cohorts[1].retention[0].rate, null);
  assert.equal(data.funnel.conversion, 2 / 3);
  assert.equal(data.sessions, 7);
  assert.equal(data.handsPerSession, 8 / 7);
  assert.equal(data.games[0].hands, 8);
  assert.equal(data.tournaments[0].fill, 0.7);
  assert(!/alpha|private|secret|legacy/.test(JSON.stringify(data)));
});
test('seat hour replacement is idempotent, grouped across rooms, and expires after 93 days', () => {
  const { sql } = storage();
  const hour = start * 24 + 1;
  for (const joins of [1, 2, 2]) saveSeats(sql, 'a', { hour, joins });
  saveSeats(sql, 'b', { hour, joins: 3 });
  assert.equal(seatHealth(sql, hour + 1).joins, 5);
  assert.equal(readSeats(sql, hour, hour + 1).length, 1);
  seatHealth(sql, hour + 24 * 94);
  assert.equal(readSeats(sql, hour, hour + 1).length, 0);
});
test('alerts respect sample floors and isolated authentication outcomes', async () => {
  const { aggregate } = await import('./observer.mjs');
  const login = status => ({
    outcome: 'ok',
    event: {
      request: { url: 'https://test/api/auth/login?secret=private', method: 'POST' },
      response: { status },
    },
  });
  const rows = aggregate([login(200), login(401)], 't', 16, () => 1);
  assert.deepEqual(
    rows.map(x => [x.group, x.calls]),
    [
      ['api.auth.login.success', 1],
      ['api.auth.login.failure', 1],
    ]
  );
  assert(!JSON.stringify(rows).includes('private'));
  const auth = n => [
    { workload: 'api.auth.login.success', calls: 14 },
    { workload: 'api.auth.login.failure', calls: n },
  ];
  assert.deepEqual(betaAlerts(auth(5), null), []);
  assert.deepEqual(betaAlerts(auth(6), { connections: 20, disconnects: 10 }), [
    'High sign-in failure rate',
    'High seated disconnect volume',
  ]);
  assert.deepEqual(betaAlerts([{ workload: 'api.auth.register.failure', calls: 20 }], null), [
    'High registration failure rate',
  ]);
});
test('active player forecasts preserve shared storage and missing measurements', () => {
  const { defaults, costReport } = load('costs');
  const policy = defaults('2026-11'),
    now = start * DAY + 86400000;
  assert(costReport(now, policy, [], [], [], []).activeScenarios.every(x => x.usd === null));
  const metrics = [
    {
      day: '2026-11-01',
      collected: now,
      usage: { project: { requests: 2e6, d1GB: 2 }, account: { requests: 2e6, d1GB: 2 } },
    },
  ];
  const models = costReport(now, policy, metrics, [], [], [], 100).activeScenarios;
  assert.deepEqual(
    models.map(x => x.players),
    [100, 500, 1000, 10000]
  );
  assert(models[3].usd > models[1].usd);
});
test('spending alerts require six snapshots, a dollar increase, and the configured spike factor', () => {
  const { costSpike } = load('beta-alerts');
  assert(!costSpike(null, { samples: 10, average: 2 }, 3));
  assert(!costSpike(10, { samples: 5, average: 1 }, 3));
  assert(!costSpike(0.8, { samples: 6, average: 0.1 }, 3));
  assert(!costSpike(6, { samples: 6, average: 2 }, 3));
  assert(costSpike(7, { samples: 6, average: 2 }, 3));
  const { incidents } = require('./recovery.cjs');
  assert.deepEqual(
    incidents(
      {
        created: 1,
        summary: '{"notifications":["budget"]}',
        alerts: '["Hosting forecast spike","High sign-in failure rate"]',
      },
      1
    ),
    ['budget']
  );
});
