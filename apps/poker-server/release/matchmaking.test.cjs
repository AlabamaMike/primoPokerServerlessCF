const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const path = require('node:path');
const code = buildSync({
  entryPoints: ['../src/matchmaking.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  alias: {
    '@primo-poker/persistence': path.resolve('./match-test-exports.ts'),
    zod: require.resolve('zod/v3'),
  },
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'require', code)(mod, require);
const { Matchmaker } = mod.exports;
const now = Date.now(),
  prefs = {
    gameType: 'omaha',
    bettingStructure: 'pot_limit',
    maxPlayers: 6,
    smallBlind: 5,
    bigBlind: 10,
    buyIn: 200,
    autoConsolidate: false,
  };
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE listings(id PRIMARY KEY,summary,activity INTEGER)');
  const sql = {
    exec(q, ...args) {
      const all = db.prepare(q).all(...args);
      return {
        toArray: () => all,
        one: () => all[0],
        rowsWritten: db.prepare('select changes() n').get().n,
      };
    },
  };
  const notices = [],
    calls = [];
  const env = {
    GAME_TABLES: {
      idFromName: String,
      get: room => ({
        fetch: async url => {
          calls.push([room, new URL(url).pathname]);
          throw Error('Lost response');
        },
      }),
    },
  };
  const tools = { refresh: async () => {}, wake: async () => {}, defer: () => {}, notice: async (...a) => notices.push(a) };
  const open = () => new Matchmaker(sql, env, tools),
    pool = open();
  const insert = (id, extra = {}) => {
    const row = {
      ...prefs,
      id,
      minBuyIn: 100,
      maxBuyIn: 400,
      timeBank: 30,
      playerCount: 5,
      createdAt: now,
      ...extra,
    };
    sql.exec('insert or replace into listings values(?,?,?)', id, JSON.stringify(row), now);
    return row;
  };
  const enqueue = (player, at, target = null) =>
    sql.exec(
      'INSERT INTO mm_queue(player,id,due,expires,target,terms) VALUES(?,?,?,?,?,?)',
      player,
      player,
      at,
      at + 1800000,
      target,
      JSON.stringify(prefs)
    );
  return { pool, sql, open, insert, enqueue, notices, calls, env };
}
test('FIFO survives restarts, respects reservations, expires exactly once and frees capacity', () => {
  const { pool, open, insert, enqueue } = setup();
  insert('full', { reserved: 1 });
  insert('ok');
  enqueue('a', now, 'ok');
  enqueue('b', now, 'ok');
  enqueue('c', now + 1);
  assert.deepEqual(
    pool.allocate(now).map(r => r.player),
    ['a']
  );
  const restarted = open();
  assert.equal(restarted.counts(now).get('ok').waiting, 2);
  assert.equal(restarted.next(now), now + 1);
  assert.equal(restarted.allocate(now + 59999).length, 0);
  assert.equal(restarted.expired(now + 60000)[0].id, 'a');
  assert.equal(restarted.expired(now + 60000).length, 0);
  assert.deepEqual(
    restarted.allocate(now + 60000).map(r => r.id),
    ['b']
  );
  assert.equal(restarted.expired(now + 1800002).length, 2);
  assert.equal(restarted.next(now + 1800002), null);
});
test('seat status distinguishes no destination, missing room and failed table reads', async () => {
  const { pool, insert, calls } = setup();
  const status = async tableId => (await (await pool.request('me', 'status', { tableId })).json()).data;
  assert.equal((await status()).currentSeat, null);
  assert.equal((await status('missing')).currentSeat.state, 'absent');
  assert.equal(calls.length, 0);
  insert('room');
  const result = await status('room');
  assert.equal(result.currentSeat.state, 'unknown');
  assert.equal(result.consolidation.enabled, null);
  assert.deepEqual(calls, [['room', '/match/status']]);
});
test('compatible candidate ordering ignores own seats, incompatible stakes, full and tournament listings', () => {
  const { pool, insert, enqueue } = setup();
  insert('own', { members: [{ id: 'a' }] });
  insert('high', { bigBlind: 11 });
  insert('t', { gameFormat: 'tournament' });
  insert('full', { playerCount: 6 });
  insert('wrong', { bettingStructure: 'no_limit' });
  insert('range', { maxBuyIn: 199 });
  insert('empty', { playerCount: 0 });
  insert('young', { playerCount: 4 });
  insert('old', { playerCount: 4, createdAt: now - 1 });
  enqueue('a', now);
  assert.equal(pool.allocate(now)[0].room, 'old');
});
test('an ambiguous table RPC never falls through to a second room and a later publication recovers the receipt', async () => {
  const { pool, insert, calls, open, env } = setup();
  env.DB = {
    prepare: q => ({
      bind: () => ({ first: async () => (q.includes('username') ? 'Test' : null) }),
    }),
  };
  const old = insert('a');
  insert('b');
  const request = { idempotencyKey: 'operation', preferences: prefs };
  assert.equal((await pool.request('me', 'quick-seat', request)).status, 409);
  assert.equal((await open().request('me', 'quick-seat', request)).status, 409);
  assert.deepEqual(calls, [['a', '/match/in']]);
  open().onListing({ ...old, members: [{ id: 'me', key: 'operation', seat: 3 }] });
  const replay = await open().request('me', 'quick-seat', request);
  assert.equal((await replay.json()).data.seatIndex, 3);
  assert.equal(calls.length, 1);
});
test('automatic consolidation never releases a mismatched seat or debits after an uncertain source response', async () => {
  const { pool, sql, insert, calls, env } = setup();
  insert('a', { timeBank: 45 });
  const b = insert('b', {
    playerCount: 1,
    members: [{ id: 'me', movable: { hold: 'original', chips: 200 } }],
  });
  pool.onListing(b);
  const trigger = async () => {
    sql.exec('UPDATE mm_solo SET due=0');
    await pool.alarm();
  };
  await trigger();
  assert.equal(calls.length, 0);
  insert('a');
  env.GAME_TABLES.get = room => ({
    fetch: async url => {
      const route = new URL(url).pathname;
      calls.push([room, route]);
      if (route === '/match/check') return new Response(null, { status: 204 });
      throw Error('No source confirmation');
    },
  });
  await trigger();
  await trigger();
  assert.deepEqual(calls, [
    ['a', '/match/check'],
    ['b', '/match/out'],
  ]);
});
test('read and mutation budgets are isolated per player and window', () => {
  const { pool } = setup();
  for (let i = 0; i < 30; i++) assert(pool.permit('a', now));
  assert(!pool.permit('a', now));
  assert(pool.permit('b', now));
  for (let i = 0; i < 60; i++) assert(pool.permit('a', now, true));
  assert(!pool.permit('a', now, true));
  assert(pool.permit('a', now + 60000));
});
