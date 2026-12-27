const { GameTableDurableObject: Simple } = require('../simple-game-table-do');
const { TableDurableObject: Table } = require('../durable-objects');
const { state, socket, pair, http } = require('./worker-fixtures');
beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  delete globalThis.WebSocketPair;
  jest.useRealTimers();
  jest.restoreAllMocks();
});
function simple() {
  const worker = new Simple(state(), {});
  const peers = new Map();
  const peer = id => {
    if (!peers.has(id)) peers.set(id, socket());
    return peers.get(id);
  };
  const send = async (id, type, extra = {}) => {
    const ws = peer(id);
    await worker.webSocketMessage(
      ws,
      JSON.stringify({ type, payload: { tableId: 't', playerId: id, username: id, ...extra } })
    );
    return ws.messages.at(-1);
  };
  const act = (id, action, amount) => send(id, 'player_action', { action, amount });
  const latest = () =>
    peer('a')
      .messages.filter(e => e.type === 'table_state_update')
      .at(-1).data;
  return { worker, peer, send, act, latest };
}
test('upgrade, message dispatch, malformed packets and heartbeat', async () => {
  const { worker, send, peer } = simple();
  const server = pair(),
    get = http(worker);
  expect((await get('/')).status).toBe(404);
  const headers = { Upgrade: 'websocket', 'X-Player-ID': 's', 'X-Username': 'Sam' };
  expect((await get('/', undefined, 'GET', headers)).status).toBe(400);
  expect((await get('/', undefined, 'GET', { ...headers, 'X-Table-ID': 't' })).status).toBe(101);
  expect(server.messages[0].type).toBe('connection_confirmed');
  await server.emit('message', { data: '{' });
  await server.emit('message', {
    data: JSON.stringify({ type: 'heartbeat', payload: { playerId: 's' } }),
  });
  expect(server.messages.at(-1).type).toBe('heartbeat_ack');
  await server.emit('close', { code: 1000, reason: 'closed' });
  await send('a', 'connection_established');
  await worker.webSocketMessage(peer('a'), '{');
  expect(peer('a').messages.at(-1).type).toBe('error');
  expect((await send('a', 'unknown')).type).toBe('error');
  expect((await send('a', 'leave_table')).type).toBe('error');
  expect((await send('a', 'chat_message', { message: 'test' })).type).toBe('error');
});
test('joins, rule failures, chips, all streets and public broadcasts', async () => {
  const { send, act, peer, latest } = simple();
  await send('a', 'join_table');
  expect((await act('a', 'check')).type).toBe('error');
  expect((await send('a', 'join_table')).type).toBe('error');
  await send('b', 'join_table');
  await send('c', 'spectate_table');
  expect(peer('c').messages.some(m => m.type === 'spectate_success')).toBe(true);
  await send('a', 'heartbeat');
  await send('c', 'chat_message', { message: 'hello' });
  expect(peer('b').messages.at(-1).type).toBe('chat_message');
  for (const message of ['', 'x'.repeat(201)])
    expect((await send('b', 'chat_message', { message })).type).toBe('error');
  for (const move of [
    ['missing', 'call'],
    ['b', 'bet', 30],
    ['a', 'check'],
    ['a', 'raise'],
    ['a', 'bet', -5],
    ['a', 'raise', 10],
    ['a', 'raise', 3000],
    ['a', 'bad'],
  ]) {
    expect((await act(...move)).type).toBe('error');
  }
  await act('a', 'raise', 40);
  expect(latest().pot).toBe(70);
  await act('b', 'call');
  expect(latest().pot).toBe(100);
  expect(latest().communityCards).toHaveLength(3);
  for (const count of [4, 5, 5]) {
    await act(latest().currentPlayer, 'check');
    await act(latest().currentPlayer, 'check');
    expect(latest().communityCards).toHaveLength(count);
  }
  expect(latest().phase).toBe('showdown');
  expect(latest().players[0]).not.toHaveProperty('holeCards');
  await act(latest().currentPlayer, 'check');
  expect(peer('a').messages.some(m => m.type === 'hand_winner')).toBe(true);
  await jest.advanceTimersByTimeAsync(5100);
  expect(peer('a').messages.filter(m => m.type === 'hand_started')).toHaveLength(2);
});
test('short stack can fold, remaining player gets the pot, disconnect expires', async () => {
  const { worker, send, act, peer } = simple();
  await send('a', 'join_table', { chipCount: 15 });
  await send('b', 'join_table');
  expect((await act('a', 'call')).type).toBe('error');
  await act('a', 'fold');
  expect(peer('b').messages.find(m => m.type === 'hand_winner').data).toMatchObject({
    winnerId: 'b',
    winAmount: 30,
  });
  await worker.webSocketClose(peer('a'), 1000, 'closed', true);
  await jest.advanceTimersByTimeAsync(65000);
  expect((await send('a', 'leave_table')).type).toBe('error');
});
test('nine seats, full response and voluntary departure', async () => {
  const { send, peer } = simple();
  for (const id of 'abcdefghi') await send(id, 'join_table');
  expect((await send('j', 'join_table')).data.error).toMatch(/full/);
  await send('i', 'leave_table');
  expect(peer('i').messages.some(m => m.type === 'leave_table_success')).toBe(true);
});
test('durable table persists seat changes, chat and table state', async () => {
  const memory = state();
  const table = new Table(memory, {}),
    call = http(table);
  const user = { playerId: 'a', message: 'hello' };
  for (const [url, body, method] of [
    ['/join', user],
    ['/chat', user],
    ['/state', {}, 'PUT'],
    ['/leave?playerId=a', undefined, 'DELETE'],
  ]) {
    expect((await call(url, body, method)).status).toBe(404);
  }
  expect((await call('/create', { config: { id: 't', maxPlayers: 1 } })).ok).toBe(true);
  expect((await call('/chat', user)).status).toBe(404);
  expect((await call('/join', user)).ok).toBe(true);
  expect((await call('/join', { playerId: 'b' })).status).toBe(400);
  expect((await call('/chat', user)).ok).toBe(true);
  expect((await call('/action', user)).status).toBe(400);
  expect((await call('/state', { gameState: { pot: 20 } }, 'PUT')).ok).toBe(true);
  const view = await (await call('/state')).json();
  expect(view.table.gameState.pot).toBe(20);
  const restored = new Table(state({ table: view.table }), {});
  expect((await http(restored)('/players')).ok).toBe(true);
  const ws = socket();
  for (const type of ['join_table', 'chat', 'player_action', 'unknown'])
    await restored.webSocketMessage(ws, JSON.stringify({ ...user, type }));
  await restored.webSocketMessage(ws, '{');
  expect(ws.messages.map(m => m.type)).toEqual(['table_state', 'action_result', 'error', 'error']);
  expect((await call('/leave?playerId=a', undefined, 'DELETE')).ok).toBe(true);
  await call('/table', undefined, 'DELETE');
  expect(memory.values.size).toBe(0);
  for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
    const body = ['POST', 'PUT'].includes(method) ? {} : undefined;
    expect((await call('/missing', body, method)).status).toBe(method === 'PATCH' ? 405 : 404);
  }
});
test('stored game instance receives bets, rejections and failures', async () => {
  const s = state(),
    processBet = jest
      .fn()
      .mockResolvedValueOnce({ success: true, newGameState: { pot: 3 } })
      .mockResolvedValueOnce({ success: false })
      .mockRejectedValue(new Error('failed'));
  s.storage.get.mockResolvedValue({ players: new Map(), game: { processBet } });
  s.storage.put.mockResolvedValue(undefined);
  const t = new Table(s, {}),
    ws = socket();
  await t.webSocketMessage(ws, JSON.stringify({ type: 'player_action', amount: 3, playerId: 'a' }));
  expect(ws.messages[0].payload.newGameState.pot).toBe(3);
  expect((await (await http(t)('/action', { playerId: 'a' })).json()).success).toBe(false);
  expect((await http(t)('/action', { playerId: 'a' })).status).toBe(500);
});
