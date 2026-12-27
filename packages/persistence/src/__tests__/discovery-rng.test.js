const { LobbyManager } = require('../lobby-manager');
const { TableRegistryDurableObject: Registry } = require('../table-registry-do');
const { SecureRNGDurableObject: Rng } = require('../secure-rng-do');
const { DeckCommitmentScheme } = require('@primo-poker/security');
const { state, http, request, pair } = require('./worker-fixtures');
const config = {
  name: 'River',
  stakes: { bigBlind: 10, smallBlind: 5 },
  maxPlayers: 2,
  gameType: 'texas_holdem',
  isPrivate: false,
};
const players = ['a', 'b'].map(id => ({ id, status: 'playing', username: id, chipCount: 100 }));
const gameState = { phase: 'showdown', pot: 100 };
beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  delete globalThis.WebSocketPair;
  jest.useRealTimers();
});
test('lobby filters, seat reservations, private tables and waitlist progression', async () => {
  const lobby = new LobbyManager();
  const open = await lobby.createTable(config, 'a');
  const locked = await lobby.createTable({ ...config, isPrivate: true, password: 'secret' }, 'a');
  expect((await lobby.joinTable('missing', 'a')).success).toBe(false);
  expect((await lobby.reserveSeat('missing', 'a')).success).toBe(false);
  expect((await lobby.reserveSeat(open, 'a')).success).toBe(true);
  expect((await lobby.reserveSeat(locked, 'b')).success).toBe(true);
  expect((await lobby.joinTable(locked, 'a')).error).toMatch(/Password/);
  expect(await lobby.joinTable(open, 'a')).toMatchObject({ success: true, chipCount: 1000 });
  expect(lobby.getPlayerTable('a')).toBe(open);
  expect((await lobby.joinTable(locked, 'a', 'secret')).success).toBe(false);
  expect(
    await lobby.getAvailableTables({
      gameType: config.gameType,
      minStakes: 5,
      maxStakes: 10,
      minPlayers: 1,
      maxPlayers: 2,
      isPrivate: false,
      hasSeatsAvailable: true,
      searchTerm: 'river',
    })
  ).toHaveLength(1);
  await lobby.joinTable(open, 'b');
  expect((await lobby.reserveSeat(open, 'c')).success).toBe(false);
  for (let i = 0; i < 2; i++)
    expect((await lobby.joinTable(open, 'c')).waitingListPosition).toBe(1);
  expect((await lobby.getAvailableTables())[0].tableId).toBe(locked);
  jest.advanceTimersByTime(5000);
  await lobby.updateTableStats(open, { players: new Map(players.map(p => [p.id, p])), gameState });
  expect(await lobby.getTableStatistics(open)).toMatchObject({ biggestPot: 100, totalHands: 1 });
  expect(await lobby.leaveTable('a')).toBe(true);
  expect(lobby.getTable(open).waitingList).toBe(0);
  expect(await lobby.leaveTable('a')).toBe(false);
  await lobby.updateTableStats(open, { players: [] });
  expect(await lobby.removeTable(open)).toBe(true);
  expect(await lobby.removeTable(open)).toBe(false);
  jest.advanceTimersByTime(36 * 60000);
  expect(lobby.getTable(locked)).toBeUndefined();
});
test('registry mutation routes require POST and validate identifiers', async () => {
  const s = state({ registry_state: { tables: {} } }),
    registry = new Registry(s, {}),
    call = http(registry);
  for (const path of ['create', 'join', 'leave', 'update']) {
    expect((await call('/tables/' + path)).status).toBe(405);
    expect((await call('/tables/' + path, {})).status).toBe(400);
  }
  expect((await call('/missing')).status).toBe(404);
  const post = async (path, data) => (await call('/tables/' + path, data)).json();
  const {
    data: { tableId },
  } = await post('create', { config, creatorId: 'a' });
  await post('create', { config, creatorId: 'b' });
  for (const id of ['a', 'b'])
    expect((await post('join', { tableId, playerId: id })).success).toBe(true);
  expect((await post('join', { tableId: 'bad', playerId: 'c' })).success).toBe(false);
  expect((await post('update', { tableId, table: { players, gameState } })).success).toBe(true);
  expect((await (await call('/tables/stats')).json()).data).toMatchObject({
    totalTables: 2,
    totalPlayers: 2,
  });
  const url =
    '/tables?minStakes=10&maxStakes=10&hasSeatsAvailable=true&search=River&gameType=texas_holdem';
  expect((await (await call(url)).json()).data.totalTables).toBe(1);
  expect((await post('leave', { playerId: 'b' })).success).toBe(true);
  expect((await post('leave', { playerId: 'b' })).success).toBe(false);
  expect(s.values.has('registry_state')).toBe(true);
});
test('registry websocket sends snapshots, ping and periodic updates and stops on close', async () => {
  const registry = new Registry(state(), {});
  expect((await registry.handleWebSocket(request('/'))).status).toBe(400);
  const server = pair();
  expect(
    (await registry.handleWebSocket(request('/', undefined, 'GET', { Upgrade: 'websocket' })))
      .status
  ).toBe(101);
  await server.emit('open');
  for (const m of [{ type: 'get_tables' }, { type: 'get_tables', filters: {} }, { type: 'ping' }])
    await server.emit('message', { data: JSON.stringify(m) });
  expect(server.messages.at(-1).type).toBe('pong');
  await jest.advanceTimersByTimeAsync(5001);
  await server.emit('close');
  const count = server.messages.length;
  expect(count).toBeGreaterThanOrEqual(5);
  await jest.advanceTimersByTimeAsync(5001);
  expect(server.messages).toHaveLength(count);
});
function rng(s = state(), env = {}) {
  const worker = new Rng(s, env);
  return {
    worker,
    send: async (type, data) => (await http(worker)('/', { type, tableId: 't', data })).json(),
  };
}
test('RNG request validation and operation accounting', async () => {
  const { worker, send } = rng();
  await worker.alarm();
  for (const type of [
    'shuffle',
    'random_int',
    'random_bytes',
    'commit_deck',
    'reveal_deck',
    'unknown',
  ])
    expect((await send(type)).success).toBe(false);
  for (const [type, data] of [
    ['shuffle', { deck: [] }],
    ['shuffle', { deck: Array(53).fill(1) }],
    ['random_int', { min: 2, max: 2 }],
    ['random_int', { min: 0 }],
    ['random_int', { min: -1, max: 10 }],
    ['random_bytes', { length: 0 }],
    ['random_bytes', { length: 1025 }],
    ['commit_deck', { deck: [] }],
    ['commit_deck', { deck: [], gameId: 'g' }],
    ['reveal_deck', { deck: [] }],
    ['reveal_deck', { deck: [], gameId: 'missing' }],
  ])
    expect((await send(type, data)).success).toBe(false);
  expect((await send('random_int', { min: 5, max: 6 })).data.value).toBeGreaterThanOrEqual(5);
  expect((await send('random_bytes', { length: 12 })).data.bytes).toHaveLength(12);
  const deck = DeckCommitmentScheme.createStandardDeck();
  expect((await send('shuffle', { deck })).data.shuffledDeck).toEqual(expect.arrayContaining(deck));
  expect((await send('get_status')).data.status.operationCount).toBe(3);
  expect((await worker.fetch(request('/'))).status).toBe(500);
});
test('reloading the durable object preserves the deck for a later reveal and expires it on schedule', async () => {
  const s = state(),
    bucket = { put: jest.fn() },
    env = { AUDIT_BUCKET: bucket };
  const payload = { deck: DeckCommitmentScheme.createStandardDeck(), gameId: 'g' };
  expect((await rng(s, env).send('commit_deck', payload)).success).toBe(true);
  const { worker, send } = rng(s, env);
  expect((await send('reveal_deck', { ...payload, deck: payload.deck.slice(1) })).success).toBe(
    false
  );
  expect((await send('reveal_deck', payload)).data.reveal.revealProof.deckIntegrity).toBe(true);
  await worker.alarm();
  expect(s.storage.setAlarm).toHaveBeenCalled();
  jest.advanceTimersByTime(8 * 86400000);
  await worker.alarm();
  expect((await send('reveal_deck', payload)).success).toBe(false);
  expect((await send('get_status')).data.status.auditLogCount).toBe(0);
  expect(bucket.put).toHaveBeenCalled();
});
test('audit batches flush, restore rate limits and expire the rolling window', async () => {
  const s = state(),
    bucket = { put: jest.fn() },
    env = { AUDIT_BUCKET: bucket };
  const { send } = rng(s, env);
  for (let i = 0; i < 52; i++) await send('random_int', { min: 1, max: 10 });
  expect(bucket.put).toHaveBeenCalled();
  const saved = s.values.get('rng_state');
  saved.auditLogs = Array(1000).fill(saved.auditLogs[0]);
  s.storage.getAlarm.mockResolvedValue(123);
  const restored = rng(s, env);
  expect((await http(restored.worker)('/', { type: 'get_status', tableId: 't' })).status).toBe(429);
  jest.advanceTimersByTime(301000);
  expect((await restored.send('get_status')).success).toBe(true);
});
