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
    alias: { zod: require.resolve('zod/v3') },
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

test('release summaries normalize activity and price a distinct dealt player once', () => {
  const now = Date.parse('2026-05-10T12:00:00Z');
  const hour = now / 3600000;
  const samples = [
    {
      hour,
      release: 'a',
      workload: 'api.tables',
      samples: 1,
      calls: 8,
      cpu: 10,
      elapsed: 80,
      errors: 0,
      slow: 0,
    },
    {
      hour,
      release: 'b',
      workload: 'api.tables',
      samples: 2,
      calls: 16,
      cpu: 10,
      elapsed: 160,
      errors: 1,
      slow: 0,
    },
  ];
  const result = costReport(now, policy, [], samples, [], [], 2);
  assert.equal(result.releases.length, 2);
  assert.equal(result.releases.find(x => x.release === 'b').cpuPerThousand, 625);
  assert.deepEqual(result.topCpu, [['api.tables', 20]]);
  assert.equal(result.units.find(x => x.unit === 'activePlayer').allocated, 2.5);
  assert(!policySchema.safeParse({ ...policy, notifications: ['custom-url'] }).success);
});

test('staff and player sign-in windows are isolated, bounded and reset without storing network addresses', async t => {
  const { loginLimit } = load('../src/auth-limit.ts');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE players(username,email);CREATE TABLE sessions(expires_at);CREATE TABLE staff_audit(outcome,created)'
  );
  const sql = require('node:fs').readFileSync('../migrations/0015_reliability.sql', 'utf8');
  db.exec(sql);
  db.exec(sql);
  const adapter = {
    prepare: sql => ({ bind: (...args) => ({ first: () => db.prepare(sql).get(...args) }) }),
  };
  const req = new Request('https://example.invalid', {
    headers: { 'CF-Connecting-IP': '192.0.2.5' },
  });
  for (let i = 0; i < 12; i++) assert.equal(await loginLimit(req, adapter, true, 10), undefined);
  const limit = await loginLimit(req, adapter, true, 11);
  assert.equal(limit.status, 429);
  assert.equal(limit.headers.get('Retry-After'), '300');
  assert.equal(await loginLimit(req, adapter, false, 12), undefined);
  assert.equal(await loginLimit(req, adapter, true, 300000), undefined);
  const rows = db.prepare('SELECT bucket,attempts FROM auth_windows').all();
  assert.equal(rows.length, 3);
  assert(rows.every(x => /^[0-9a-f]{64}$/.test(x.bucket)));
  const plan = db
    .prepare(
      'EXPLAIN QUERY PLAN ' +
        require('node:fs')
          .readFileSync('../../../packages/api/src/routes.ts', 'utf8')
          .match(
            /SELECT 1 FROM players WHERE username = \? COLLATE NOCASE\s+UNION ALL SELECT 1 FROM players WHERE email = \? COLLATE NOCASE/
          )[0]
    )
    .all('a', 'b');
  assert(
    plan.some(x => x.detail.includes('player_name_nocase')) &&
      plan.some(x => x.detail.includes('player_email_nocase'))
  );
});

test('incident preferences apply to operations alerts, never to a lost heartbeat', () => {
  const { incidents } = require('./recovery.cjs');
  const row = {
    created: 100,
    summary: JSON.stringify({ notifications: ['budget'] }),
    alerts: JSON.stringify([
      'Wallet unavailable',
      'Projected budget exceeded',
      'Projected budget exceeded',
    ]),
  };
  assert.deepEqual(incidents(row, 200), ['budget']);
  assert.deepEqual(incidents({ ...row, summary: '{}' }, 200), ['service', 'budget']);
  assert.deepEqual(incidents(row, 6000000), ['snapshot']);
  assert.deepEqual(incidents(null, 200), ['snapshot']);
});
test('a failed integrity check cannot record a healthy daily D1 backup or touch production', async () => {
  const { inspect } = require('./recovery.cjs');
  let writes = 0;
  const req = async (path, body) => {
    if (path.endsWith('settings')) {
      const name = path.includes('-staging') ? 'staging' : 'production';
      return {
        result: {
          bindings: [
            { name: 'DB', type: 'd1', id: name },
            { name: 'ENVIRONMENT', text: name },
          ],
        },
      };
    }
    assert(path.startsWith('/d1/database/staging/'));
    if (path.endsWith('bookmark')) return { success: true, result: { bookmark: 'private' } };
    if (body.sql.startsWith('INSERT')) writes++;
    return {
      success: true,
      result: [{ success: true, results: body.sql.startsWith('PRAGMA') ? [{}] : [] }],
    };
  };
  await assert.rejects(inspect(req, true), /Foreign key/);
  assert.equal(writes, 0);
});
const { inspectLedger, chatAllowed, pairSignals } = load(
  '../../../packages/persistence/src/safety.ts'
);
test('legacy gross holds and linked fractional correction reconcile without modifying history', () => {
  const rows = [
    ['deposit', 10000, 10000],
    ['deposit', 10.5, 10010.5],
    ['buy_in', -200, 10010.5],
    ['cash_out', 200, 10010.5],
    ['adjustment', -0.5, 10010],
  ].map(([type, amount, balance], i) => ({ playerId: 'a', id: String(i), type, amount, balance }));
  Object.assign(rows.at(-1), { frozenAmount: 0, totalBalance: 10010 });
  const s = {
    wallets: new Map([['a', { balance: 10010 }]]),
    transactions: new Map([['a', rows]]),
    frozenAmounts: new Map(),
  };
  assert.equal(inspectLedger(s, 1000).counts.legacyVerified, 1);
  assert.equal(inspectLedger(s, 5).counts.partial, 1);
  rows[2].id = '1';
  assert.equal(inspectLedger(s, 1000).counts.anomalies, 1);
  rows[2].id = '2';
  rows[3].amount = 199;
  assert.equal(inspectLedger(s, 1000).counts.anomalies, 1);
});
test('review signals exclude tournaments and avoid assigning multi-way losses', () => {
  const hand = {
    format: 'cash',
    gameId: 'game',
    bigBlind: 2,
    players: [
      { id: 'a', paid: 20, award: 0 },
      { id: 'b', paid: 20, award: 40 },
    ],
    actions: [{ action: 'fold', playerId: 'a' }],
  };
  const repeat = (h, n) => Array.from({ length: n }, (_, i) => ({ ...h, gameId: String(i) }));
  assert.deepEqual(pairSignals(repeat(hand, 2)), []);
  const [p] = pairSignals(repeat(hand, 3));
  assert.equal(p.largeFolds, 3);
  assert.equal(p.netBB, -30);
  assert.deepEqual(pairSignals(repeat({ ...hand, format: 'tournament' }, 50)), []);
  const other = { ...hand, players: [...hand.players, { paid: 10, id: 'c', award: 0 }] };
  assert.equal(pairSignals(repeat(other, 20), 'b').length, 2);
  assert.equal(pairSignals(repeat(other, 20))[0].netBB, 0);
  assert.equal(chatAllowed('Good hand!'), true);
  assert.equal(chatAllowed('hTTPs://example.invalid'), false);
  assert.equal(chatAllowed('s\u200bhit'), false);
});
function mailModule(path) {
  const file = buildSync({
    entryPoints: [path],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    alias: { '@primo-poker/persistence': './promotion-dependencies.ts', zod: require.resolve('zod/v3') },
    external: ['@primo-poker/security', 'cloudflare:email'],
  }).outputFiles[0];
  const target = { exports: {} };
  class EmailMessage {
    constructor(from, to, raw) {
      Object.assign(this, { from, to, raw });
    }
  }
  new Function('module', 'require', file.text)(target, name =>
    name === 'cloudflare:email'
      ? { EmailMessage }
      : name === '@primo-poker/security'
        ? {}
        : require(name)
  );
  return target.exports;
}
test('branded mail is multipart, restricts dynamic content, stores only a code digest, and removes failed codes', async () => {
  const { deliver } = mailModule('../src/player-safety.ts');
  const { mime, template, send, notify } = mailModule('../src/mail.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE friend_relationships(id,sender_id,receiver_id,status); CREATE TABLE block_list(blocker_id,blocked_id); CREATE TABLE players(id TEXT PRIMARY KEY,email TEXT); INSERT INTO players VALUES ('test','player@example.com'); CREATE TABLE sessions(player_id,expires_at); CREATE TABLE staff_restrictions(player_id,applied_at);"
  );
  for (const file of ['0016_player_safety', '0017_email', '0018_inbox'])
    db.exec(require('node:fs').readFileSync('../migrations/' + file + '.sql', 'utf8'));
  const messages = [];
  const env = {
    ENVIRONMENT: 'staging',
    DB: {
      prepare: sql => ({
        bind: (...args) => ({
          run: () => ({ meta: db.prepare(sql).run(...args) }),
          first: key => db.prepare(sql).get(...args)?.[key],
        }),
      }),
    },
    EMAIL: {
      send: async m => {
        messages.push(m);
      },
    },
  };
  const to = 'player@example.com';
  assert(await deliver(env, 'test', to, 'verify'));
  assert(await deliver(env, 'test', to, 'verify'));
  assert.equal(messages.length, 1);
  const [{ from, raw }] = messages;
  assert.equal(from, 'noreply@mail.primopoker.club');
  assert(raw.includes('Subject: [Staging] Primo Poker | Verify your email'));
  const [plain, html] = raw
    .split('Content-Transfer-Encoding: base64\r\n\r\n')
    .slice(1)
    .map(x => Buffer.from(x.split('\r\n--')[0], 'base64').toString());
  const key = plain.match(/[a-f0-9]{48}/)[0];
  assert(html.includes(key) && html.includes('♠') && html.includes('15 minutes'));
  assert.throws(() => mime(to + '\r\nBcc: x@example.com', template('security', false)));
  assert.throws(() => template('reset', false, '<script>'));
  assert(!template('tournament', false).subject.includes('Staging'));
  const row = db.prepare('SELECT digest,expires FROM security_codes').get();
  assert.equal(row.digest, require('node:crypto').createHash('sha256').update(key).digest('hex'));
  assert(row.expires > Date.now() && row.expires <= Date.now() + 900000);
  db.exec('INSERT INTO player_security(player,verified_email) SELECT id,email FROM players');
  await notify(env, 'test', 'support', 'a');
  assert.equal(messages.length, 1);
  db.exec('INSERT INTO mail_preferences SELECT id,email,1,1 FROM players');
  for (const kind of ['tournament', 'support']) {
    await notify(env, 'test', kind, 'b');
    await notify(env, 'test', kind, 'b');
  }
  assert.equal(messages.length, 3);
  db.exec("UPDATE players SET email='other@example.com'");
  await notify(env, 'test', 'support', 'c');
  assert.equal(messages.length, 3);
  for (let n = 0; n < 6; n++) assert.equal(await send(env, to, 'security'), n < 5);
  env.EMAIL.send = async () => {
    throw Object.assign(Error('hidden'), { code: 'E_RECIPIENT_SUPPRESSED' });
  };
  assert.equal(await deliver(env, 'test', to, 'reset'), false);
  assert.equal(db.prepare('SELECT count(*) n FROM security_codes').get().n, 1);
  assert.equal(
    db.prepare("SELECT SUM(volume) n FROM mail_events WHERE outcome IN ('blocked','limited')").get()
      .n,
    2
  );
  assert(!JSON.stringify(db.prepare('SELECT * FROM mail_guard').all()).includes(to));
  db.close();
});
test('mail cost shares the allowance and delivery reports exclude other domains and avoid duplicate counts', () => {
  const { summarize } = require('./mail-metrics.cjs');
  const date = '2026-05-06';
  const row = (status, count, sendingDomain = 'mail.primopoker.club') => ({
    count,
    dimensions: { date, status, sendingDomain },
  });
  const summary = summarize(
    [
      row('delivered', 3),
      row('sent', 4),
      row('deliveryFailed', 1),
      row('delivered', 2, 'elsewhere.example'),
    ],
    date,
    date
  )[date];
  assert.equal(summary.accountSent, 6);
  assert.equal(summary.delivered, 3);
  assert.equal(summary.deliveryFailed, 1);
  assert.throws(() => summarize([row('delivered', -1)], date, date));
  assert.equal(price({ emails: 3000 }, {}, policy).marginal, 0);
  assert.equal(price({ emails: 1000 }, { emails: 4000 }, policy).marginal, 0.35);
});
test('staff mail verifies ownership, isolates players, retries only definite refusals and stops after revocation',async t=>{
 const {staffControl,dispatchStaff}=mailModule('../src/staff-alerts.ts');
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`CREATE TABLE staff_accounts(id TEXT PRIMARY KEY,role,expires_at);
 CREATE TABLE staff_audit(actor,action,created);
 CREATE TABLE players(email);
 INSERT INTO staff_accounts VALUES('admin','admin',NULL),('second','admin',NULL);
 INSERT INTO players VALUES('player@example.invalid');
 CREATE TABLE ops_snapshot(created,summary,alerts,hour,release);
 CREATE TABLE ops_hour(hour,calls,errors,slow,samples);`);
 for(const name of ['0017_email','0029_staff_delivery'])
   db.exec(require('node:fs').readFileSync('../migrations/'+name+'.sql','utf8'));
 const D1={
   prepare(sql){
    const make=args=>({
     bind:(...args)=>make(args),
     run:async()=>({meta:db.prepare(sql).run(...args)}),
     first:async()=>db.prepare(sql).get(...args),
     all:async()=>({results:db.prepare(sql).all(...args)})
    });
    return make([]);
   },batch:rows=>Promise.all(rows.map(r=>r.run()))
 };
 const letters=[];
 let mode='';
 const env={ENVIRONMENT:'production',DB:D1,EMAIL:{send:async message=>{
   if(mode)throw Object.assign(new Error('test'),{code:mode});
   letters.push(message);
 }}};
 const act=(staff,body)=>staffControl(env,staff,body,action=>D1.prepare('INSERT INTO staff_audit VALUES(?,?,?)').bind(staff,action,Date.now()));
 const verify=address=>({action:'verify',address});
 assert.equal((await act('second',verify('PLAYER@example.invalid'))).status,409);
 assert.equal(letters.length,0);
 assert.equal((await act('admin',verify('ops@example.invalid'))).status,200);
 const text=Buffer.from(letters[0].raw.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0],'base64').toString();
 const code=text.match(/[a-f0-9]{48}/)[0];
 assert(!JSON.stringify(db.prepare('SELECT * FROM ops_contacts').all()).includes(code));
 await dispatchStaff(env);
 assert.equal(letters.length,1);
 assert((await act('admin',{action:'confirm',code})).ok);
 const stamp=Date.now()-10000;
 const sample=(n,alerts)=>db.prepare('INSERT INTO ops_snapshot VALUES(?,?,?,?,?)').run(stamp+n,'{}',JSON.stringify(alerts),n,'version');
 sample(1,['Runtime errors detected']);
 await Promise.all([dispatchStaff(env),dispatchStaff(env)]);
 await dispatchStaff(env);
 assert.equal(letters.length,3);
 assert(letters.every(m=>m.to==='ops@example.invalid'));
 assert(letters.some(m=>m.raw.includes('Daily operations summary')));
 assert(letters.some(m=>m.raw.includes('Operations incident')));
 sample(2,[]);
 mode='E_RATE_LIMIT_EXCEEDED';
 await dispatchStaff(env);
 const state=()=>db.prepare("SELECT state FROM ops_dispatch WHERE kind='recovery'").get().state;
 assert.equal(state(),'retry');
 db.exec("UPDATE ops_dispatch SET updated=0 WHERE kind='recovery'");
 mode='connection-lost';
 await dispatchStaff(env);
 assert.equal(state(),'uncertain');
 mode='';
 await dispatchStaff(env);
 assert.equal(letters.length,3);
 sample(3,['Wallet reconciliation mismatch']);
 db.exec("UPDATE staff_accounts SET role='auditor' WHERE id='admin'");
 await dispatchStaff(env);
 assert.equal(letters.length,3);
 assert.equal(db.prepare('SELECT count(*) n FROM ops_dispatch').get().n,0);
});

test('hosting contribution uses attributed revenue and distinguishes missing, zero and negative', () => {
  const { playerEconomics } = load('../src/costs.ts');
  const report = (netRevenueUSD, invoice = null, n = 10) =>
    playerEconomics(n, 8, { ...policy, netRevenueUSD, invoice });
  assert.equal(report(null).contributionUSD,null);
  assert.equal(report(0).marginPercent,null);
  assert.equal(report(0).contributionUSD,-8);
  assert.equal(report(-1).marginPercent,null);
  assert.equal(report(100, 25).contributionPerPlayerUSD,7.5);
  assert.equal(report(100, 25).marginPercent,75);
  assert.equal(report(100, 0).basis,'invoice_share');
  assert.equal(report(100,null,0).hostingPerPlayerUSD,null);
  assert.equal(report(100,null,null).revenuePerPlayerUSD,null);
  assert.equal(playerEconomics(2,null,{...policy,netRevenueUSD:10}).contributionUSD,null);
  assert(!policySchema.safeParse({...policy,netRevenueUSD:1.005}).success);
  assert(policySchema.safeParse({...policy,netRevenueUSD:-1.23}).success);
});
