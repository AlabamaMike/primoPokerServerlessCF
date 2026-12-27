const { DatabaseSync } = require('node:sqlite');
const {
  D1PlayerRepository,
  D1GameRepository,
  D1TournamentRepository,
  R2HandHistoryStorage,
  KVSessionStore,
} = require('../repositories');
const { DeltaUpdateGenerator } = require('../delta-update-generator');
const { LobbyDirectory } = require('../lobby-directory');
const { http } = require('./worker-fixtures');
let db;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
});
afterEach(() => db.close());
const d1 = {
  prepare(query) {
    const statement = db.prepare(query);
    const bound = (...args) => {
      const values = args.map(v => (typeof v === 'boolean' ? Number(v) : v));
      return {
        first: async () => statement.get(...values),
        all: async () => ({ results: statement.all(...values) }),
        run: async () => statement.run(...values),
      };
    };
    return { ...bound(), bind: bound };
  },
};
test('player lookup, update, dealer flag and optional fields', async () => {
  db.exec(
    'CREATE TABLE players(id PRIMARY KEY,username,email,chip_count,status,is_dealer,time_bank,created_at,updated_at,position,last_action)'
  );
  const repo = new D1PlayerRepository(d1);
  expect(await repo.findByEmail('email')).toBeNull();
  expect(await repo.findByUsername('name')).toBeNull();
  const { id } = await repo.create({
    username: 'name',
    email: 'email',
    chipCount: 100,
    timeBank: 30,
    isDealer: true,
    status: 'active',
  });
  expect((await repo.findByEmail('email')).id).toBe(id);
  expect((await repo.findByUsername('name')).isDealer).toBe(true);
  await repo.update(id, { chipCount: 123 });
  db.prepare('UPDATE players SET position=?,last_action=?').run('{"seat":1}', 1000);
  expect(await repo.findById(id)).toMatchObject({
    chipCount: 123,
    position: { seat: 1 },
    lastAction: new Date(1000),
  });
  await repo.delete(id);
  await expect(repo.update(id, {})).rejects.toThrow(/not found/);
});
test('game state round trips pots, board and legacy null columns', async () => {
  db.exec(
    'CREATE TABLE games(table_id,game_id PRIMARY KEY,phase,pot,side_pots,community_cards,current_bet,min_raise,active_player_id,dealer_id,small_blind_id,big_blind_id,hand_number,created_at,updated_at)'
  );
  const repo = new D1GameRepository(d1);
  await repo.create({
    tableId: 't',
    gameId: 'g',
    phase: 'flop',
    pot: 10,
    sidePots: [5],
    communityCards: [{ rank: 'K' }],
    currentBet: 1,
    minRaise: 2,
    activePlayerId: 'p',
    dealerId: 'a',
    smallBlindId: 'b',
    bigBlindId: 'c',
    handNumber: 1,
  });
  await repo.update('g', { pot: 20 });
  expect(await repo.findByTableId('t')).toMatchObject([{ pot: 20, sidePots: [5] }]);
  db.exec('UPDATE games SET side_pots=NULL, community_cards=NULL');
  expect(await repo.findById('g')).toMatchObject({ sidePots: [], communityCards: [] });
  await repo.delete('g');
  await expect(repo.update('g', {})).rejects.toThrow(/not found/);
});
test('tournament status filters and registrations', async () => {
  db.exec(
    'CREATE TABLE tournaments(id PRIMARY KEY,name,buy_in,prize_pool,max_players,registered_players,start_time,status,structure,created_at,updated_at)'
  );
  const repo = new D1TournamentRepository(d1);
  const { id } = await repo.create({
    name: 't',
    buyIn: 10,
    prizePool: 100,
    maxPlayers: 10,
    registeredPlayers: ['a'],
    startTime: new Date(),
    status: 'registering',
    structure: { levels: [] },
  });
  expect(await repo.findActive()).toMatchObject([{ id, registeredPlayers: ['a'] }]);
  await repo.update(id, { status: 'finished' });
  expect(await repo.findActive()).toEqual([]);
  db.exec('UPDATE tournaments SET registered_players=NULL');
  expect((await repo.findById(id)).registeredPlayers).toEqual([]);
  await repo.delete(id);
  await expect(repo.update(id, {})).rejects.toThrow(/not found/);
});
test('R2 history sorts numerically and deletes only requested hands', async () => {
  const values = new Map();
  const repo = new R2HandHistoryStorage({
    put: (k, v) => values.set(k, v),
    get: k => (values.has(k) ? new Response(values.get(k)) : null),
    delete: k => values.delete(k),
    list: ({ prefix }) => ({
      objects: [...values.keys(), 'gone']
        .filter(k => k.startsWith(prefix) || k === 'gone')
        .map(key => ({ key })),
    }),
  });
  for (const n of [10, 1]) await repo.storeHandHistory('game', n, { handNumber: n });
  expect(await repo.getHandHistory('game', 1)).toEqual({ handNumber: 1 });
  expect((await repo.getGameHandHistory('game')).map(h => h.handNumber)).toEqual([1, 10]);
  await repo.deleteHandHistory('game', 1);
  expect(await repo.getHandHistory('game', 1)).toBeNull();
  expect(values.size).toBe(1);
  await repo.deleteHandHistory('game');
  expect(values.size).toBe(0);
});
test('KV sessions can renew, merge and expire', async () => {
  const sessions = new Map(),
    put = jest.fn((k, v) => sessions.set(k, v));
  const repo = new KVSessionStore({
    put,
    get: k => sessions.get(k),
    delete: k => sessions.delete(k),
  });
  const id = await repo.createSession('a', { count: 1 });
  await repo.updateSession(id, { count: 2 });
  await repo.updateSession(id, { active: true }, 45);
  expect(put.mock.calls.at(-1)[2].expirationTtl).toBe(45);
  expect(await repo.getSession(id)).toMatchObject({ count: 2, active: true });
  await repo.deleteSession(id);
  await expect(repo.updateSession(id, {})).rejects.toThrow(/not found/);
});
test('directory validates pagination, applies filters, sorts and counts actual hands', async () => {
  const call = http(
    new LobbyDirectory({
      storage: { sql: { exec: (query, ...params) => db.prepare(query).all(...params) } },
    })
  );
  expect((await call('/tables')).status).toBe(405);
  expect((await call('/unknown')).status).toBe(404);
  for (const extra of [
    { cursor: -1 },
    { cursor: 'nan' },
    { limit: 0 },
    { limit: 101 },
    { limit: 2.5 },
    { filters: { seatsAvailable: 'invalid' } },
  ])
    expect((await call('/tables', { filters: {}, limit: 10, ...extra })).status).toBe(400);
  for (const [i, bigBlind] of [2, 10, 20].entries()) {
    const row = {
      id: String(i),
      name: 'Demo ' + i,
      playerCount: i + 1,
      gameType: 'omaha',
      maxPlayers: 3,
      smallBlind: bigBlind / 2,
      bigBlind,
      createdAt: 1 + i,
      lastActivity: Date.now(),
      revision: 1,
      isActive: true,
      totals: { hands: 2, chips: 40 + i * 2, flopPlayers: 4, recent: [Date.now(), 0] },
    };
    await call('/tables', row, 'PUT');
  }
  const read = async (filters = {}, field = 'stakes', limit = 10) =>
    (await call('/tables', { filters, sort: { field, direction: 'asc' }, limit })).json();
  for (const [filters, count] of [
    [{ minStakes: 10, maxStakes: 10 }, 1],
    [{ search: 'demo 1' }, 1],
    [{ hasSeats: false }, 1],
    [{ gameType: 'holdem' }, 0],
    [{ stakes: ['medium', '10/20'] }, 2],
    [{ seatsAvailable: '1' }, 1],
    [{ seatsAvailable: '1-2' }, 2],
  ]) {
    expect((await read(filters)).tables).toHaveLength(count);
  }
  for (const sort of ['stakes', 'players', 'avgPot', 'handsPerHour', 'createdAt']) {
    const result = await read({}, sort, 1);
    expect(result.tables[0].name).toBe('Demo 0');
    expect(result.pagination.cursor).toBe('1');
  }
});
test('apply lobby patches without changing the previous view', () => {
  const g = new DeltaUpdateGenerator();
  const original = { tables: { a: { avgPot: 0 }, old: {} }, stats: [1] };
  const patch = g.generatePatch([
    { type: 'STATS_UPDATED', tableId: 'a', stats: { avgPot: 45, handsPerHour: 12 } },
  ]);
  patch.push(
    { op: 'add', path: '/tables/b', value: { avgPot: 10 } },
    { op: 'remove', path: '/tables/old' }
  );
  expect(g.applyPatch(original, patch).tables).toEqual({
    a: { avgPot: 45, handsPerHour: 12 },
    b: { avgPot: 10 },
  });
  expect(original.tables.a.avgPot).toBe(0);
  for (const op of ['add', 'remove', 'replace']) {
    for (const path of ['/stats/x', '/tables/missing/name'])
      expect(g.applyPatch(original, [{ op, path, value: 1 }])).toEqual(original);
  }
});

test('generated patches include only defined updated fields', () => {
  const g = new DeltaUpdateGenerator();
  const patch = g.generatePatch([
    { type: 'TABLE_CREATED', tableId: 'a', data: { name: 'A' } },
    { type: 'TABLE_UPDATED', tableId: 'a', fields: ['name', 'status'], updates: { name: 'B' } },
    { type: 'TABLE_UPDATED', tableId: 'a' },
    { type: 'STATS_UPDATED', tableId: 'a' },
    { type: 'TABLE_REMOVED', tableId: 'b' },
  ]);
  expect(patch).toHaveLength(3);
  expect(g.applyPatch({ tables: { b: {} } }, patch)).toEqual({ tables: { a: { name: 'B' } } });
});
