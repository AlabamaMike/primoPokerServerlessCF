const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const code = buildSync({
  stdin: {
    contents: "export * from '../src/rankings';export * from '../src/ranking-store';",
    resolveDir: __dirname,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  write: false,
  format: 'cjs',
  alias: { zod: require.resolve('zod/v3') },
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'require', code)(mod, require);
const { RankingStore, Rankings, quarter, progress } = mod.exports;
const start = Date.UTC(2026, 9, 2),
  q = quarter(start),
  end = Date.UTC(2027, 0, 1),
  lock = end + 48 * 3600000;
const ids = ['a', 'b', 'c', 'd'];
const names = new Map(ids.map(p => [p, p.toUpperCase()]));
const seats = (field = ids, k = 1) =>
  field.map((id, i) => ({ id, paid: k * 10, award: i < field.length / 2 ? k * 20 : 0 }));
const event = (id, at = start) => ({
  id,
  status: 'completed',
  finishedAt: at,
  entrants: ids,
  finishes: ids.map((playerId, i) => ({ playerId, place: [1, 2, 2, 4][i] })),
});
function fixture() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return {
        toArray: () => rows,
        one: () => rows[0],
        rowsWritten: db.prepare('select changes() n').get().n,
      };
    },
  };
  const store = new RankingStore(sql, start);
  const publicIds = new Set(ids),
    bans = new Set();
  const env = {
    PROFILE_DO: {
      idFromName: n => n,
      get: () => ({
        fetch: async (url, opt) =>
          Response.json(
            JSON.parse(opt.body)
              .filter(id => publicIds.has(id))
              .map(id => [id, names.get(id)])
          ),
      }),
    },
    DB: {
      prepare: () => ({
        bind: json => ({
          all: async () => ({
            results: JSON.parse(json)
              .filter(id => !bans.has(id))
              .map(id => ({ id })),
          }),
        }),
      }),
    },
  };
  const api = new Rankings(store, env, { transactionSync: f => f() });
  const read = async (input = {}, now = start) =>
    await (await api.read({ action: 'board', player: 'a', ...input }, now)).json();
  return { sql, store, api, read, bans, publicIds };
}
test('quarter boundaries, late receipts and archival lock survive restarts', () => {
  const { sql, store } = fixture();
  assert.equal(store.seasons(start)[0].scoringStartsAt, start);
  assert.equal(store.seasons(end)[0].id, '2027-Q1');
  assert.equal(store.seasons(end)[1].state, 'settling');
  for (const at of [start - 1, start + 1]) store.cash(at, 10, seats(), start);
  assert.equal(store.get(q, 'cash', 'a'), undefined);
  store.cash(end - 1, 10, seats(), lock - 1);
  store.cash(end - 1, 10, seats(), lock);
  store.cash(end, 10, seats(), end);
  const again = new RankingStore(sql, lock);
  assert.equal(again.launch, start);
  assert.equal(again.get(q, 'cash', 'a').games, 1);
  assert.equal(again.get(q + 1, 'cash', 'a').games, 1);
  assert.equal(again.seasons(lock)[1].state, 'final');
  assert.equal(again.seasons(Date.UTC(2029, 0, 1)).length, 8);
  again.clean(Date.UTC(2029, 0, 1));
  assert.equal(again.get(q, 'cash', 'a'), undefined);
});
test('cash results normalize stakes, cap extremes and require distinct opponents', () => {
  const { store } = fixture();
  for (let i = 1; i <= 10; i++) store.cash(start, 10 * i, seats(['a', 'b'], i), start);
  const p = () => progress('cash', store.get(q, 'cash', 'a'));
  assert.equal(p().remainingGames, 0);
  assert.equal(p().remainingOpponents, 2);
  assert.equal(p().tier, null);
  assert.equal(store.get(q, 'cash', 'a').points, 100);
  store.cash(start, 1, seats(['a', 'c'], 100), start);
  store.cash(start, 1, seats(['a', 'd'], 200), start);
  assert.equal(store.get(q, 'cash', 'a').points, 500);
  assert.equal(p().recentRatings.length, 10);
  assert.equal(p().qualified, true);
  assert.equal(p().rating, 1016);
  store.cash(start, 0, seats(), start);
  store.cash(start, 1, seats(['a', 'a']), start);
  assert.equal(p().games, 12);
});
test('tournament scores split tied places, ignore duplicate settlements, club and cancelled events', () => {
  const { store } = fixture();
  store.tournament({ ...event('club'), clubId: 'private' }, start);
  store.tournament({ ...event('cancel'), status: 'cancelled' }, start);
  store.tournament({ ...event('partial'), finishes: [] }, start);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 2; j++) store.tournament(event('event' + i), start);
  const ratings = ids.map(id => progress('tournament', store.get(q, 'tournament', id)));
  assert.deepEqual(
    ratings.map(r => r.rating),
    [1100, 1000, 1000, 900]
  );
  assert(ratings.every(r => r.games === 3 && r.qualified));
  assert.equal(store.get(q, 'cash', 'a'), undefined);
});
test('competition ties share ranks across pages, hidden and restricted entrants cannot leak', async () => {
  const { store, read, publicIds, bans } = fixture();
  for (let i = 0; i < 10; i++) store.cash(start, 1, seats(), start);
  assert.equal((await read()).data.entries.length, 0);
  for (const id of ids) store.share(q, id, true);
  assert.deepEqual(
    (await read()).data.entries.map(r => r.rank),
    [1, 1, 3, 3]
  );
  const page = (await read({ offset: 1, limit: 2 })).data;
  assert.deepEqual(
    page.entries.map(r => r.playerId),
    ['b', 'c']
  );
  assert.equal(page.pagination.nextOffset, 3);
  bans.add('a');
  publicIds.delete('b');
  store.share(q, 'd', false);
  const board = (await read()).data;
  assert.deepEqual(
    board.entries.map(r => r.playerId),
    ['c']
  );
  assert.equal(board.entries[0].rank, 1);
  assert(!('recentRatings' in board.entries[0]));
  assert.equal((await read({ action: 'me' })).data.rank, null);
});
test('rollover freezes shared champions, preserves gaps after opt-out and starts a clean season', async () => {
  const { store, api, read, publicIds } = fixture();
  for (const id of ids) store.share(q, id, true);
  for (let i = 0; i < 10; i++) store.cash(start, 1, seats(), start);
  await api.hourly(lock - 1);
  assert.equal(store.closed(q), false);
  await api.hourly(lock);
  assert.equal(store.closed(q), true);
  const old = { season: '2026-Q4' };
  const personal = async player => (await read({ ...old, action: 'me', player }, lock)).data;
  for (const id of ['a', 'b']) assert((await personal(id)).champion);
  await read({ ...old, action: 'visibility', visible: false }, lock);
  publicIds.delete('b');
  await api.hourly(lock + 1);
  assert.deepEqual(
    (await read(old, lock)).data.entries.map(r => r.rank),
    [3, 3]
  );
  assert.equal((await personal('a')).finalRank, 1);
  assert.equal(
    (await read({ ...old, action: 'visibility', visible: true }, lock)).error.code,
    'SEASON_CLOSED'
  );
  const fresh = (await read({ action: 'me' }, lock)).data;
  assert.equal(fresh.games, 0);
  assert.equal(fresh.optedIn, false);
  assert.equal(fresh.rating, 1000);
  assert.equal(fresh.champion, false);
});
