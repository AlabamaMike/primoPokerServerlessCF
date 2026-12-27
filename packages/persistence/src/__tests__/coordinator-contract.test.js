const { LobbyCoordinatorDurableObject: Lobby } = require('../lobby-coordinator-do');
const { state, http, pair, socket } = require('./worker-fixtures');
const config = {
  name: 'River',
  maxPlayers: 2,
  gameType: 'omaha',
  isPrivate: false,
  stakes: { bigBlind: 2, smallBlind: 1 },
};
const headers = { Authorization: 'Bearer fixture' };
const players = ['Bob', 'Mary', 'Eve'].map((username, i) => ({
  playerId: username,
  username,
  isActive: i < 2,
}));
function service(s = state()) {
  const lobby = new Lobby(s, {}),
    call = http(lobby);
  const create = (tableId, change = {}) =>
    call(
      '/tables/create',
      { tableId, creatorId: 'a', config: { ...config, ...change } },
      'POST',
      headers
    );
  const post = (op, body) => call('/tables/' + op, body, 'POST', headers);
  const connect = async id => {
    const ws = pair();
    const res = await call('/', undefined, 'GET', {
      Upgrade: 'websocket',
      ...(id ? { 'X-Client-ID': id } : {}),
    });
    expect(res.status).toBe(101);
    return ws;
  };
  const send = async (ws, type, payload = {}) => {
    await lobby.webSocketMessage(ws, JSON.stringify({ type, payload }));
    return ws.messages.at(-1);
  };
  return { lobby, call, post, create, connect, send, s };
}
beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  delete globalThis.WebSocketPair;
  jest.useRealTimers();
});
test('coordinator access rules and table creation requirements', async () => {
  const { call, post, create } = service();
  for (const op of ['update', 'create', 'remove']) {
    expect((await call('/tables/' + op)).status).toBe(405);
    for (const Authorization of ['', 'Basic test'])
      expect((await call('/tables/' + op, {}, 'POST', { Authorization })).status).toBe(401);
    expect((await post(op, {})).status).toBe(op === 'create' ? 400 : 404);
  }
  for (const change of [
    { name: '' },
    { gameType: null },
    { stakes: null },
    { maxPlayers: 1.5 },
    { maxPlayers: 1 },
  ])
    expect((await create('a', change)).status).toBe(400);
  expect((await call('/player/location')).status).toBe(400);
  expect((await call('/missing')).status).toBe(404);
});
test('player locations, statistics, filters and removal survive reloading', async () => {
  const { call, post, create, s } = service();
  await create('low');
  await create('high', {
    name: 'High',
    gameType: 'texas_holdem',
    stakes: { bigBlind: 20, smallBlind: 10 },
  });
  jest.advanceTimersByTime(1000);
  expect((await post('update', { tableId: 'low', players, pot: 40, phase: 'SHOWDOWN' })).ok).toBe(
    true
  );
  await post('update', { tableId: 'low', pot: 20, phase: 'SHOWDOWN' });
  const next = service(s);
  const locate = async name =>
    (await (await next.call('/player/location?playerId=' + name)).json()).data.tableId;
  expect(await locate('Bob')).toBe('low');
  expect(await locate('Eve')).toBeNull();
  const list = async query => (await (await next.call('/tables?' + query)).json()).data.tables;
  expect(
    (await list('minStakes=1&maxStakes=3&minPlayers=2&maxPlayers=2&search=bob')).map(t => t.tableId)
  ).toEqual(['low']);
  expect(await list('search=unknown')).toHaveLength(0);
  expect(await list('hasSeatsAvailable=true')).toHaveLength(1);
  expect(await list('search=river')).toHaveLength(1);
  expect((await next.post('remove', { tableId: 'low' })).ok).toBe(true);
  expect(await locate('Bob')).toBeNull();
  expect((await call('/health')).ok).toBe(true);
});
test('POST filters, stable cursor and cache expiry', async () => {
  const { create, call } = service();
  await create('a');
  await create('b', { stakes: { smallBlind: 5, bigBlind: 10, currency: 'EUR' } });
  await create('c', { stakes: { smallBlind: 10, bigBlind: 20 }, gameType: 'texas_holdem' });
  const list = async body => (await call('/tables', body)).json();
  const first = await list({ limit: 1, sort: { field: 'stakes', direction: 'asc' } });
  expect(first.tables[0].id).toBe('a');
  expect(await list({ limit: 1, sort: { field: 'stakes', direction: 'asc' } })).toEqual(first);
  expect((await list({ cursor: first.pagination.cursor })).tables).toHaveLength(2);
  expect((await list({ cursor: 'unknown' })).tables).toHaveLength(3);
  for (const field of ['players', 'stakes', 'avgPot', 'handsPerHour', 'other'])
    expect((await list({ sort: { field, direction: 'desc' } })).tables).toHaveLength(3);
  for (const [filters, count] of [
    [{ stakes: ['medium'] }, 1],
    [{ stakes: ['high'] }, 1],
    [{ seatsAvailable: '1-1' }, 0],
    [{ seatsAvailable: '1-3' }, 3],
    [{ gameType: 'omaha' }, 2],
  ])
    expect((await list({ filters })).pagination.total).toBe(count);
  jest.advanceTimersByTime(15000);
  for (let limit = 1; limit <= 101; limit++)
    expect((await list({ limit })).pagination.total).toBe(3);
});
test('subscriber filters, stats, closed connections and cleanup', async () => {
  const { lobby, create, connect, send, post, s } = service();
  const first = await connect('one'),
    second = await connect();
  await create('a');
  expect((await send(first, 'set_filters', { filters: { gameType: 'omaha' } })).type).toBe(
    'tables_update'
  );
  expect((await send(first, 'get_tables')).type).toBe('tables_update');
  expect((await send(second, 'get_tables')).type).toBe('tables_update');
  expect((await send(first, 'get_table_stats', { tableId: 'a' })).type).toBe('table_stats');
  expect((await send(first, 'get_table_stats', { tableId: 'missing' })).type).toBe('error');
  expect((await send(first, 'heartbeat')).type).toBe('heartbeat_ack');
  await send(first, 'unknown');
  await lobby.webSocketMessage(first, '{');
  await send(socket(), 'heartbeat');
  await post('update', { tableId: 'a', players });
  await post('remove', { tableId: 'a' });
  await lobby.webSocketClose(first, 1000, 'closed');
  second.readyState = 3;
  await send(second, 'heartbeat');
  const broken = await connect('bad');
  broken.send.mockImplementation(() => {
    throw Error('gone');
  });
  await send(broken, 'heartbeat');
  await connect('idle');
  await create('idle');
  await jest.advanceTimersByTimeAsync(32 * 60000);
  expect(s.values.get('lobbyState').tables.idle).toBeUndefined();
});
