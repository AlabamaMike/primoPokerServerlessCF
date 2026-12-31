const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const { validateEvidence, promotionGuard, identitySets } = require('./readiness.cjs');
const drill = require('./restore-drill.cjs');

function load(entry) {
  const mod = { exports: {} };
  const source = buildSync({
    entryPoints: [entry],
    alias: { '@primo-poker/persistence': './rehearsal-deps.ts', '@primo-poker/shared': '../../../packages/shared/src/economy.ts', zod:require.resolve('zod/v3') },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  new Function('module', 'require', source.outputFiles[0].text)(mod, require);
  return mod.exports;
}
const { boundedBody } = load('../src/request-limit.ts');
const { rehearsalURL, scratchRequest, rehearse } = load('../src/restore-rehearsal.ts');

test('request limits count actual bytes, respect strings, and preserve form uploads', async () => {
  const request = (body, headers = {}) =>
    new Request('https://test.invalid/', {
      method: 'POST',
      body,
      headers,
      duplex: 'half',
    });
  const text = JSON.stringify({ text: '🥇\\\"' + ',[]{}'.repeat(5000) });
  const size = Buffer.byteLength(text);
  assert.equal(await (await boundedBody(request(text), size)).text(), text);
  assert.equal(await boundedBody(request(text), size - 1), null);
  assert.equal(await boundedBody(request('x', { 'Content-Length': 'invalid' })), null);
  assert.equal(await boundedBody(request('x', { 'Content-Length': '9' }), 8), null);
  assert.equal(await boundedBody(request('['.repeat(65) + ']'.repeat(65))), null);
  assert.equal(await boundedBody(request(JSON.stringify(Array(4097).fill(0)))), null);
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(6));
      c.enqueue(new Uint8Array(4));
      c.close();
    },
  });
  assert.equal(await boundedBody(request(stream), 9), null);
  const form = new FormData();
  form.append('label', 'profile');
  assert.equal((await (await boundedBody(request(form))).formData()).get('label'), 'profile');
});

const now = Date.now();
const snapshot = {
  created: now,
  d1: now,
  objects: now,
  alerts: '[]',
  summary: JSON.stringify({ history: { anomalies: 0 }, gross: 500, held: 100 }),
};
test('promotion blocks stale checkpoints, stale operations, unavailable or inconsistent ledgers', () => {
  validateEvidence(snapshot, now);
  for (const change of [
    { d1: null },
    { objects: now + 1 },
    { objects: now - 36 * 3600000 - 1 },
    { created: now - 90 * 60000 - 1 },
    { summary: '{}' },
    { summary: '{"history":{"anomalies":1},"gross":10,"held":0}' },
    { summary: '{"history":{"anomalies":0},"gross":10,"held":12}' },
    { alerts: '["Wallet reconciliation mismatch"]' },
    { alerts: '["Tournament progression stalled"]' },
  ])
    assert.throws(() => validateEvidence({ ...snapshot, ...change }, now));
});

test('promotion uses deployed version, permits new accounts and detects removals even at equal counts', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE players(id TEXT PRIMARY KEY);
      CREATE TABLE staff_accounts(id TEXT,role TEXT,expires_at INTEGER);
      CREATE TABLE poker_clubs(id TEXT);
      INSERT INTO staff_accounts VALUES('staff','admin',null);
      INSERT INTO poker_clubs VALUES('club');
      WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<1004)
        INSERT INTO players SELECT i FROM n`);
    const query = async (q, params = []) =>
      q.includes('ops_snapshot') ? [snapshot] : db.prepare(q).all(...params);
    assert.equal((await identitySets(query))[0].size, 1005);
    const request = async ({ path }) => {
      assert(path.endsWith('/versions/live'));
      return {
        result: {
          id: 'live',
          resources: {
            bindings: [
              { name: 'VERSION', text: 'compatible' },
              { name: 'WALLET_LAYOUT', text: '2' },
            ],
          },
        },
      };
    };
    const guard = await promotionGuard(request, '/test', 'live', query);
    db.exec("INSERT INTO players VALUES('extra')");
    await guard.verify();
    db.exec("DELETE FROM players WHERE id='9'");
    await assert.rejects(guard.verify(), /identity/);
    db.exec("INSERT INTO players VALUES('9');UPDATE staff_accounts SET role='moderator'");
    await assert.rejects(guard.verify(), /identity/);
  } finally {
    db.close();
  }
});

test('no restore or cleanup when scratch database identity changes', async () => {
  const actions = [];
  const id = crypto.randomUUID();
  const request = async ({ method, body }) => {
    actions.push(method);
    return { success: true, result: { uuid: id, name: body?.name ?? 'wrong' } };
  };
  await assert.rejects(drill(request, '/test', drill.schema()), /Unexpected drill target/);
  assert.deepEqual(actions, ['POST', 'GET', 'GET']);
});

test('scratch schema recovers related records and cleanup runs even when data was not restored', async () => {
  for (const restore of [true, false]) {
    const db = new DatabaseSync(':memory:');
    const id = crypto.randomUUID();
    let name,
      removed = false;
    const request = async ({ method, path, body }) => {
      const success = result => ({ success: true, result });
      if (path === '/test/d1/database') {
        name = body.name;
        return success({ name, uuid: id });
      }
      assert(path.startsWith('/test/d1/database/' + id));
      if (method === 'DELETE') {
        removed = true;
        return success({});
      }
      if (path.endsWith('/query'))
        return success([{ success: true, results: db.prepare(body.sql).all() }]);
      if (path.endsWith('/bookmark')) {
        db.exec('SAVEPOINT saved');
        return success({ bookmark: 'point' });
      }
      if (path.endsWith('/restore?bookmark=point')) {
        if (restore) db.exec('ROLLBACK TO saved');
        return success({});
      }
      return success({ name, uuid: id });
    };
    try {
      const run = drill(request, '/test', drill.schema());
      if (restore) assert((await run).restoreMs >= 0);
      else await assert.rejects(run, /Recovery mismatch/);
      assert(removed);
    } finally {
      db.close();
    }
  }
});

test('staging restore and cleanup reject live object IDs, other origins and all production calls', async () => {
  await assert.rejects(rehearse({ ENVIRONMENT: 'production' }), /Staging only/);
  const run = crypto.randomUUID();
  const ns = { idFromName: name => name };
  for (const [stage, object, url] of [
    ['production', 'staging-rehearsal:' + run, rehearsalURL],
    ['staging', 'global-wallet', rehearsalURL],
    ['staging', 'main-lobby', rehearsalURL],
    ['staging', 'staging-rehearsal:' + run, 'https://example.invalid/restore'],
  ]) {
    for (const step of ['seed', 'restore', 'cleanup']) {
      const state = { id: { equals: name => name === object } };
      const req = new Request(url, {
        method: 'POST',
        body: JSON.stringify({ run, step, bookmark: 'point' }),
      });
      assert.equal((await scratchRequest(req, state, stage, ns, 'wallet')).status, 403);
    }
  }
});

test('a failed restart without restored state must never pass the exercise', async () => {
  let balance = 10000,
    cleaned = false;
  const ns = {
    idFromName: name => name,
    get: () => ({
      async fetch(req, init) {
        if (typeof req !== 'string') {
          const { kind } = await req.json();
          balance = kind === 'reserve' ? 9500 : 10125;
        } else if (req === rehearsalURL) {
          const { step } = JSON.parse(init.body);
          if (step === 'restore') throw Error('network failure');
          if (step === 'checkpoint') return Response.json({ bookmark: 'synthetic' });
          if (step === 'cleanup') cleaned = true;
        }
        return Response.json({ ok: true, balance });
      },
    }),
  };
  await assert.rejects(
    rehearse({ ENVIRONMENT: 'staging', WALLET_DO: ns, WALLET_HMAC_SECRET: crypto.randomUUID() }),
    /balance mismatch/
  );
  assert(cleaned);
});
