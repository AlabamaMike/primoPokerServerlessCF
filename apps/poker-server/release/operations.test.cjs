const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { DatabaseSync } = require('node:sqlite');
const load = path => {
  const target = { exports: {} };
  const file = buildSync({
    entryPoints: [path],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    alias: { zod: require.resolve('zod') },
  }).outputFiles[0];
  new Function('module', 'require', file.text)(target, require);
  return target.exports;
};
const { price, costReport, defaults, policySchema } = load('../src/costs.ts');
const policy = defaults('2026-05');
test('allowances apply once to the entire account, and storage does not scale with traffic', () => {
  const p = { ...policy, fee: 3, overrides: { requests: [100, 1e6], d1GB: [0, 1] } };
  const bill = price({ requests: 40, d1GB: 2 }, { requests: 120 }, p);
  assert.equal(bill.marginal, 22);
  assert.equal(bill.standalone, 5);
  assert(Math.abs(bill.allocated - (5 + 20 / 3)) < 1e-7);
  assert.equal(price({ requests: 40, d1GB: 2 }, { requests: 120 }, p, 2).marginal, 62);
  assert.equal(price({ requests: 5 }, { requests: 90 }, p).marginal, 0);
  assert(!policySchema.safeParse({ ...policy, overrides: { bogus: [2, 3] } }).success);
  assert(!policySchema.safeParse({ ...policy, budget: -1 }).success);
});
test('partial coverage preserves unknowns and provider usage supersedes the sampled series', () => {
  const now = Date.parse('2026-05-20T03:00:00Z'),
    hour = now / 3600000;
  const blank = costReport(now, policy, [], [], [], []);
  assert.equal(blank.forecast, null);
  assert(blank.units.every(r => r.allocated === null));
  const hours = [
    { hour: hour - 1, release: 'build', workload: 'api.tables', calls: 100, cpu: 80, errors: 0 },
  ];
  const meters = [
    {
      day: '2026-05-20',
      collected: now,
      usage: { project: { requests: 80 }, account: { requests: 90 } },
    },
  ];
  const result = costReport(
    now,
    { ...policy, invoice: 42 },
    meters,
    hours,
    [
      {
        day: Math.floor(hour / 24),
        format: 'cash',
        hands: 1000,
        seatMs: 7200000,
        tableMs: 3600000,
      },
    ],
    []
  );
  assert.equal(result.daily[0].requests, 80);
  assert.equal(result.daily[0].estimatedCalls, 100);
  assert.equal(result.daily[0].cpuMs, 80);
  assert.equal(result.invoiceVariance, null);
  assert.equal(result.units[1].quantity, 2);
  assert.deepEqual(
    result.scenarios.map(s => s.players),
    [100, 1000, 10000]
  );
  assert.equal(result.weeks[0].hands, 1000);
  assert.equal(result.hasTournamentWindow, false);
});
test('Tail aggregates never persist sensitive fields, include failures once and sample successful work', async () => {
  const { aggregate } = await import('./observer.mjs');
  const trace = {
    entrypoint: 'default',
    outcome: 'ok',
    cpuTime: 3,
    wallTime: 42,
    eventTimestamp: 12345,
    logs: [{ message: 'PRIVATE' }],
    event: {
      request: {
        url: 'https://example.org/api/tables/PRIVATE?token=PRIVATE',
        headers: { authorization: 'PRIVATE' },
      },
    },
  };
  const r = aggregate([trace, { ...trace, outcome: 'exception' }], 'test', 16, () => 0);
  const closed = aggregate([{ ...trace, outcome: 'canceled' }], 'test', 1)[0];
  assert.equal(closed.errors, 0);
  assert.equal(closed.group, 'api.tables.disconnect');
  assert.equal(r[0].calls, 17);
  assert.equal(r[0].errors, 1);
  assert.equal(r[0].cpu, 51);
  assert.equal(r[0].group, 'api.tables');
  assert(!JSON.stringify(r).includes('PRIVATE'));
  assert.equal(aggregate([trace], 'test', 16, () => 1).length, 0);
  assert.equal(
    aggregate([{ ...trace, event: { getWebSocketEvent: {} } }], 'test', 1)[0].group,
    'object.socket'
  );
});
test('observer replay aggregates hourly and migration is additive on retry', async t => {
  const { default: observer } = await import('./observer.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ddl = require('fs').readFileSync('../migrations/0013_operations_telemetry.sql', 'utf8');
  db.exec(ddl);
  db.exec(ddl);
  const points = [];
  const env = {
    RELEASE: 'test',
    DB: {
      prepare: q => ({
        bind:
          (...args) =>
          () =>
            db.prepare(q).run(...args),
      }),
      batch: rows => rows.forEach(r => r()),
    },
    ANALYTICS: { writeDataPoint: v => points.push(v) },
  };
  const trace = {
    outcome: 'exception',
    eventTimestamp: 10000,
    event: { request: { url: 'https://t/api/auth/login' } },
  };
  await observer.tail([trace, trace], env);
  await observer.tail([trace], env);
  const row = db.prepare('select * from ops_hour').get();
  assert.equal(row.calls, 3);
  assert.equal(row.errors, 3);
  assert.equal(row.updates, 2);
  assert.equal(points.length, 2);
});
test('dashboard script parses in a browser context and credentials are never submitted by GET', async () => {
  const { default: worker } = await import('./console.mjs');
  const r = await worker.fetch(new Request('https://test.invalid/'), {
    CONSOLE_ORIGIN: 'https://test.invalid',
  });
  const html = await r.text();
  new (require('node:vm').Script)(html.match(/<script[^>]*>([\s\S]*)<\/script>/)[1]);
  assert(html.includes('id="signin" method="post"'));
});
test('stable full-ring presence produces zero repeated row mutations and removes exactly one departure', async t => {
  const { LobbyDirectory } = load('../../../packages/persistence/src/lobby-directory.ts');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql = {
    exec(q, ...args) {
      const rows = db.prepare(q).all(...args);
      rows.toArray = () => [...rows];
      return rows;
    },
  };
  const lobby = new LobbyDirectory({ storage: { sql, transactionSync: f => f() } });
  const send = online =>
    lobby.fetch(
      new Request('https://internal/activity', {
        method: 'PUT',
        body: JSON.stringify({ online, room: 'one', results: [] }),
      })
    );
  const seats = Array.from({ length: 9 }, (_, i) => String(i));
  await send(seats);
  const changes = () => db.prepare('SELECT total_changes() n').get().n;
  const start = changes();
  for (let n = 0; n < 100; n++) await send(seats);
  assert.equal(changes() - start, 0);
  await send(seats.slice(1));
  assert.equal(changes() - start, 1);
  await send(seats);
  assert.equal(changes() - start, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM online').get().n, 9);
});
test('collector isolates stage usage, collapses unrelated usage, preserves missing sources and redacts identifiers', async () => {
  const collect = require('./collector.cjs');
  let stored;
  const request = async ({ path, body }) => {
    if (path.endsWith('/settings'))
      return {
        result: {
          bindings: [
            { name: 'DB', type: 'd1', id: path.includes('staging') ? 'stage-id' : 'main-id' },
            { name: 'ENVIRONMENT', text: 'staging' },
          ],
        },
      };
    if (path.includes('/d1/database/')) {
      assert(path.includes('stage-id'));
      stored = JSON.parse(body.params[2]);
      return { success: true };
    }
    if (body.query.includes('worker:'))
      return {
        data: {
          viewer: {
            accounts: [
              {
                worker: [
                  {
                    dimensions: { scriptName: 'primo-poker-server-staging' },
                    count: 100,
                    sum: { cpuTimeUs: 7500 },
                  },
                  {
                    dimensions: { scriptName: 'private-other' },
                    count: 75,
                    sum: { cpuTimeUs: 4000 },
                  },
                ],
              },
            ],
          },
        },
      };
    throw Error('Access denied');
  };
  await collect(request, 'test', true, '2025-01-01', true);
  assert.deepEqual(stored.project, { requests: 100, cpuMs: 7.5 });
  assert.equal(stored.account.requests, 175);
  assert(stored.missing.includes('queue'));
  assert(!JSON.stringify(stored).includes('private-other'));
});
