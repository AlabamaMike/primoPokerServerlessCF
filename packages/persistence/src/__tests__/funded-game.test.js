const { state, http, pair, socket } = require('./worker-fixtures');
const { GameTableDurableObject: Game } = require('../game-table-do');
const { WalletManagerDurableObject: Wallet } = require('../wallet-manager-do');
const { EnhancedGameTableDurableObject: Enhanced } = require('../game-table-do-enhanced');
const config = {
  id: 't',
  name: 'Fixture',
  gameType: 'texas_holdem',
  gameFormat: 'cash',
  bettingStructure: 'no_limit',
  smallBlind: 5,
  bigBlind: 10,
  ante: 0,
  minBuyIn: 10,
  maxBuyIn: 1000,
  maxPlayers: 4,
  timeBank: 10,
};
const [a, b, c, d] = Array.from({ length: 4 }, () => crypto.randomUUID());
beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  delete globalThis.WebSocketPair;
});
function room() {
  const s = state(),
    wsState = state(),
    env = { WALLET_HMAC_SECRET: crypto.randomUUID() };
  const wallet = new Wallet(wsState, env);
  const directory = jest.fn(async () => Response.json({ success: true }));
  env.WALLET_DO = { idFromName: n => n, get: () => wallet };
  env.LOBBY_COORDINATOR = { idFromName: n => n, get: () => ({ fetch: directory }) };
  const game = new Game(s, env);
  const call = (id, path, body, upgrade = false) =>
    http(game)(path, body, body ? 'POST' : 'GET', {
      ...(id ? { 'X-Player-ID': id, 'X-Username': 'User' + id.slice(0, 4) } : {}),
      ...(upgrade ? { Upgrade: 'websocket' } : {}),
    });
  const create = options => call(a, '/create', { config: { ...config, ...options } });
  const open = async id => {
    const peer = pair();
    const res = await call(id, '/', undefined, true);
    expect(res.status).toBe(101);
    return peer;
  };
  const send = async (ws, type, payload) => {
    await game.webSocketMessage(ws, JSON.stringify({ type, payload }));
    return ws.messages.at(-1);
  };
  const close = async ws => {
    ws.readyState = 3;
    await game.webSocketClose(ws);
  };
  const snapshot = () => s.values.get('tableState');
  return { game, s, wallet, directory, call, create, open, send, close, snapshot };
}
test('invalid tables, private join, duplicate and missing identities', async () => {
  const { create, call, open, send } = room();
  expect((await call(a, '/state')).status).toBe(404);
  for (const change of [
    { bigBlind: 0 },
    { maxBuyIn: 1 },
    { ante: 1 },
    { gameFormat: 'other' },
    { gameType: 'other' },
    { bettingStructure: 'other' },
    { minBuyIn: 1.2 },
  ]) {
    expect((await create(change)).status).toBe(400);
  }
  expect((await create({ password: 'fixture' })).ok).toBe(true);
  expect((await create()).status).toBe(409);
  for (const path of ['/action', '/join']) expect((await call(null, path, {})).status).toBe(401);
  expect((await call(null, '/', undefined, true)).status).toBe(403);
  expect((await call(a, '/', undefined, true)).status).toBe(403);
  expect((await call(a, '/join', { buyIn: 100 })).status).toBe(403);
  for (const buyIn of [1, 10.5, 1001])
    expect((await call(a, '/join', { buyIn, password: 'fixture' })).status).toBe(400);
  expect((await call(a, '/join', { buyIn: 100, password: 'fixture' })).ok).toBe(true);
  expect((await call(a, '/join', { buyIn: 100, password: 'fixture' })).status).toBe(409);
  const peer = await open(a);
  expect((await send(peer, 'stand_up')).type).toBe('stand_up_success');
  expect((await call(a, '/leave')).status).toBe(409);
});
test('seat reservations, socket identity, spectator chat and expiry', async () => {
  const { game, create, open, send, snapshot } = room();
  await create();
  const one = await open(a),
    two = await open(b);
  expect((await send(one, 'spectate_table')).type).toBe('spectator_joined');
  expect((await send(one, 'heartbeat')).type).toBe('heartbeat_ack');
  expect((await send(one, 'unknown')).type).toBe('error');
  await game.webSocketMessage(one, '{');
  expect(one.messages.at(-1).type).toBe('error');
  expect((await send(one, 'join_table', { playerId: b })).type).toBe('error');
  for (const seatIndex of [0, 1])
    expect((await send(one, 'reserve_seat', { seatIndex })).type).toBe('seat_reserved');
  expect(snapshot().seatReservations).toHaveLength(1);
  for (const seatIndex of [1, 12, 1.5])
    expect((await send(two, 'reserve_seat', { seatIndex })).type).toBe('seat_unavailable');
  expect((await send(two, 'join_table', { buyIn: 100, seatIndex: 1 })).type).toBe('error');
  expect((await send(one, 'sit_down', { chipCount: 100, seatIndex: 1 })).type).toBe(
    'join_table_success'
  );
  expect((await send(one, 'spectate_table')).type).toBe('error');
  expect((await send(one, 'reserve_seat', { seatIndex: 0 })).type).toBe('seat_unavailable');
  await send(two, 'chat_message', { message: 'hello' });
  expect(one.messages.at(-1).type).toBe('chat_message');
  const count = one.messages.length;
  await send(two, 'chat_message', { message: 'x'.repeat(201) });
  expect(one.messages).toHaveLength(count);
  await send(two, 'reserve_seat', { seatIndex: 3 });
  jest.advanceTimersByTime(61000);
  await game.alarm();
  expect(snapshot().seatReservations).toHaveLength(0);
  await send(two, 'leave_spectator');
  expect(two.close).toHaveBeenCalled();
  expect((await send(one, 'leave_table')).type).toBe('leave_table_success');
  await game.webSocketMessage(socket(), '{}');
});
test('second socket, short call, waiting player and spectator sync after a hand', async () => {
  const { game, create, open, close, send, call, snapshot } = room();
  await create();
  const first = await open(a),
    second = await open(b);
  for (const peer of [first, second])
    expect((await send(peer, 'join_table', { buyIn: 100 })).type).toBe('join_table_success');
  const peers = new Map([
    [a, first],
    [b, second],
  ]);
  const { activePlayerId } = snapshot().game;
  const duplicate = await open(a);
  expect(duplicate.messages.some(m => m.type === 'hole_cards')).toBe(true);
  await close(duplicate);
  expect((await send(first, 'request_state_sync')).type).toBe('state_sync_response');
  const observer = await open(c);
  expect((await send(observer, 'sync_state')).type).toBe('state_sync_response');
  expect(observer.messages.some(m => m.type === 'hole_cards')).toBe(false);
  await send(observer, 'join_table', { buyIn: 100 });
  expect(new Map(snapshot().players).get(c).waiting).toBe(true);
  const actor = peers.get(activePlayerId);
  expect((await send(actor, 'stand_up')).type).toBe('error');
  expect((await send(actor, 'player_action', { action: 'check' })).type).toBe('error');
  await send(actor, 'player_action', { action: 'raise', amount: 95 });
  expect(actor.messages.some(m => m.type === 'action_success')).toBe(true);
  const next = snapshot().game.activePlayerId;
  expect((await call(next, '/action', { action: 'raise', amount: 90 })).ok).toBe(true);
  expect(snapshot().game.winners.reduce((n, w) => n + w.amount, 0)).toBe(200);
  await close(observer);
  jest.advanceTimersByTime(31000);
  await game.alarm();
  expect(new Map(snapshot().players).has(c)).toBe(false);
});
test('action alarm checks a matched blind and folds an unmatched bet', async () => {
  const { game, create, open, call, snapshot, send } = room();
  await create();
  for (const id of [a, b]) {
    await call(id, '/join', { buyIn: 200 });
    await open(id);
  }
  const move = async (action, amount) => {
    expect((await call(snapshot().game.activePlayerId, '/action', { action, amount })).ok).toBe(
      true
    );
  };
  await move('call');
  jest.advanceTimersByTime(11000);
  await game.alarm();
  expect(snapshot().game.phase).toBe('flop');
  await move('bet', 15);
  jest.advanceTimersByTime(11000);
  await game.alarm();
  expect(snapshot().game.phase).toBe('finished');
  jest.advanceTimersByTime(10000);
  await game.alarm();
  expect(snapshot().handNumber).toBe(2);
  const viewer = await open(d);
  await game.webSocketClose(viewer);
  await send(viewer, 'heartbeat');
  expect(viewer.close).toHaveBeenCalled();
});
test('unfunded reservations fail, listing outages retry, idle funded seats cash out', async () => {
  const { game, create, directory, call, snapshot } = room();
  directory
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  await create({ maxBuyIn: 20000 });
  expect((await call(a, '/join', { buyIn: 20000 })).ok).toBe(false);
  expect(snapshot().players).toHaveLength(0);
  expect((await call(a, '/join', { buyIn: 100 })).ok).toBe(true);
  jest.advanceTimersByTime(121000);
  await game.alarm();
  expect(snapshot().players).toHaveLength(0);
  expect(directory.mock.calls.length).toBeGreaterThan(2);
});
test('enhanced table recovery checkpoints state and reattaches a user', async () => {
  const s = state(),
    worker = new Enhanced(s, {}),
    call = http(worker);
  expect((await call('/none')).status).toBe(404);
  const connect = async path => {
    const ws = pair();
    expect((await call(path, undefined, 'GET', { Upgrade: 'websocket' })).status).toBe(101);
    return ws;
  };
  expect((await connect('/')).close).toHaveBeenCalledWith(1008, expect.any(String));
  const one = await connect('/?playerId=a&username=Alice');
  const two = await connect('/?playerId=b&username=Bob');
  expect((await (await call('/status')).json()).connectionCount).toBe(2);
  for (const type of ['heartbeat', 'request_state'])
    await one.emit('message', { data: JSON.stringify({ type }) });
  expect(one.messages.at(-1).type).toBe('game_state');
  await worker.handleStateConflict({ remoteState: { pot: 20, phase: 'flop' } });
  expect(two.messages.at(-1).type).toBe('game_update');
  expect(JSON.parse(s.values.get('snapshot')).gameState.pot).toBe(20);
  await jest.advanceTimersByTimeAsync(5001);
  await one.emit('close');
  const updated = await connect('/?playerId=a&username=Alice');
  expect(updated.messages.at(-1).type).toBe('reconnected');
  expect((await (await call('/recovery-status')).json()).gracePeriods).toEqual([]);
});

describe('public cash matching', () => {
  const claim = {
    ...config,
    buyIn: 100,
    key: crypto.randomUUID(),
    username: 'Player',
    autoConsolidate: true,
  };
  test('a reserved offer excludes direct joins and seat reservations before any hold', async () => {
    const { game, directory, create, open, send, call } = room();
    await create();
    game.env.ENVIRONMENT = 'test';
    const one = await open(a);
    directory.mockImplementation(
      async url =>
        new Response(null, { status: String(url).endsWith('/matches/admit') ? 409 : 204 })
    );
    expect((await call(a, '/join', { buyIn: 100 })).status).toBe(409);
    expect((await send(one, 'reserve_seat', { seatIndex: 1 })).type).toBe('seat_unavailable');
    expect(game.state.players.size).toBe(0);
    expect(game.state.seatReservations.size).toBe(0);
    expect((await call(a, '/match/in', claim)).status).toBe(409);
    directory.mockImplementation(async () => new Response(null, { status: 204 }));
    expect((await send(one, 'reserve_seat', { seatIndex: 1 })).type).toBe('seat_reserved');
    expect((await call(a, '/match/in', claim)).ok).toBe(true);
    expect(game.state.players.get(a)).toMatchObject({ matchKey: claim.key, autoConsolidate: true });
    expect(
      directory.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith('/matches/admit') && JSON.parse(init.body).key === claim.key
      )
    ).toBe(true);
  });
  test('only public compatible tables can receive a transfer, with rechecks at admission', async () => {
    const { call, create, game } = room();
    const hidden = room();
    await hidden.create({ isPrivate: true });
    expect((await hidden.call(a, '/match/in', claim)).status).toBe(404);
    await create();
    expect((await call(null, '/match/in', claim)).status).toBe(404);
    expect((await call(a, '/match/unknown', claim)).status).toBe(404);
    expect((await call(a, '/match/check', claim)).status).toBe(409);
    const move = { ...claim, source: 'previous' };
    expect((await call(a, '/match/in', move)).status).toBe(409);
    await call(b, '/join', { buyIn: 100 });
    for (const change of [
      { smallBlind: 1 },
      { bigBlind: 20 },
      { maxPlayers: 3 },
      { gameType: 'omaha' },
      { bettingStructure: 'pot_limit' },
      { buyIn: 9 },
      { buyIn: 1001 },
    ]) {
      expect((await call(a, '/match/in', { ...claim, ...change })).status).toBe(409);
    }
    expect((await call(b, '/match/check', claim)).status).toBe(409);
    expect((await call(a, '/match/check', claim)).status).toBe(204);
    expect((await call(a, '/match/in', move)).ok).toBe(true);
    expect(game.state.players.get(a).disconnectAt).toBeGreaterThan(Date.now());
    expect(game.state.game).toBeFalsy();
  });
  test('source rechecks stack, hold, consent, session and sole occupancy before release', async () => {
    const { game, create, call, open } = room();
    await create();
    const peer = await open(a),
      watcher = await open(c);
    await call(a, '/join', { buyIn: 100 });
    const player = game.state.players.get(a);
    const out = { ...claim, hold: player.holdId };
    expect((await call(c, '/match/consent', { enabled: true })).status).toBe(409);
    expect((await call(a, '/match/out', out)).status).toBe(409);
    expect((await call(a, '/match/consent', { enabled: true })).ok).toBe(true);
    for (const change of [{ hold: 'stale' }, { buyIn: 101 }, {}])
      expect((await call(a, '/match/out', { ...out, ...change })).status).toBe(409);
    await call(b, '/join', { buyIn: 100 });
    expect((await call(a, '/match/out', out)).status).toBe(409);
    expect(game.state.players.get(a).holdId).toBe(out.hold);
    await call(a, '/match/consent', { enabled: false });
    expect(game.state.players.get(a).autoConsolidate).toBe(false);
    await call(a, '/match/notice', { tableId: 'other', seatIndex: 1 });
    expect(peer.messages.at(-1).type).toBe('table_moved');
    expect(watcher.messages.some(m => m.type === 'table_moved')).toBe(false);
  });
});

describe('table socket close handshake and recovery', () => {
  test.each([[1000, 'done'], [1001, 'away'], [4101, 'client reset']])(
    'acknowledges the peer close %i without substituting a normal code',
    async (code, reason) => {
      const { game, create, open } = room();
      await create();
      const ws = await open(a);
      ws.readyState = 2;
      await game.webSocketClose(ws, code, reason, true);
      expect(ws.close).toHaveBeenCalledWith(code, reason);
    }
  );
  test.each([1004, 1005, 1015])('never transmits reserved close %i', async code => {
    const { game, create, open } = room();
    await create();
    const ws = await open(a);
    ws.readyState = 2;
    await game.webSocketClose(ws, code, '', true);
    expect(ws.close).toHaveBeenCalledWith();
  });
  test('transport error then close preserves the original grace deadline and seat', async () => {
    const { game, create, open, send, snapshot } = room();
    await create();
    const ws = await open(a);
    await send(ws, 'join_table', { buyIn: 100 });
    ws.close.mockImplementation(() => { ws.readyState = 3; });
    await game.webSocketError(ws, new Error('sensitive runtime details'));
    expect(ws.close).toHaveBeenCalledWith(4011, 'Table transport error');
    const seat = () => new Map(snapshot().players).get(a);
    const { disconnectAt, holdId } = seat();
    expect(disconnectAt).toBe(Date.now() + 30000);
    jest.advanceTimersByTime(5000);
    await game.webSocketClose(ws, 1006, '', false);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(seat().disconnectAt).toBe(disconnectAt);
    const replacement = await open(a);
    await game.webSocketClose(ws, 1006, '', false);
    expect(seat().disconnectAt).toBeUndefined();
    expect(seat()).toMatchObject({ holdId, chips: 100 });
    expect((await send(replacement, 'request_state_sync')).payload.isPlayer).toBe(true);
  });
  test('abnormal loss has no close to acknowledge and preserves a live sibling', async () => {
    const { game, create, open, send, snapshot } = room();
    await create();
    const first = await open(a);
    await send(first, 'join_table', { buyIn: 100 });
    const other = await open(a);
    other.readyState = 3;
    await game.webSocketClose(other, 1006, '', false);
    expect(other.close).not.toHaveBeenCalled();
    expect(new Map(snapshot().players).get(a).disconnectAt).toBeUndefined();
    expect((await send(first, 'request_state_sync')).payload.isPlayer).toBe(true);
  });
});
