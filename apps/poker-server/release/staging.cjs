const WebSocket = require('ws'),
  { HttpsProxyAgent } = require('https-proxy-agent'),
  assert = require('node:assert/strict');
const host =
  process.argv[2] === 'stage'
    ? 'https://primo-poker-server-staging.alabamamike.workers.dev'
    : 'http://127.0.0.1:' + (process.argv[3] || 8794);
const agent =
  host.startsWith('https') && process.env.HTTPS_PROXY
    ? new HttpsProxyAgent(process.env.HTTPS_PROXY)
    : undefined;
async function api(route, token, body, status = 200, method = body ? 'POST' : 'GET') {
  const target = new URL(host + '/api/' + route);
  const res = await new Promise((ok, fail) => {
    const req = require(target.protocol.slice(0, -1)).request(
      target,
      {
        agent: agent || false,
        method,
        headers: {
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      r => {
        let b = '';
        r.on('data', c => (b += c));
        r.on('end', () => ok([r.statusCode, b]));
      }
    );
    req.setTimeout(14000, () => req.destroy(new Error('timeout')));
    req.on('error', fail);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  if (status === 204 && res[0] === status) return;
  let out;
  try {
    out = JSON.parse(res[1]);
  } catch {
    throw Error(route + ' status ' + res[0] + ' non-json ' + res[1].slice(0, 75));
  }
  if (res[0] !== status || (status < 300 && !out.success))
    throw Error(route + ' returned ' + res[0] + ' ' + JSON.stringify(out.error)?.slice(0, 155));
  return out.data;
}
async function user() {
  const username = 'test' + crypto.randomUUID().slice(0, 8),
    password = crypto.randomUUID() + '!xA1',
    email = username + '@example.invalid';
  const reg = await api('auth/register', null, { username, email, password });
  await api('auth/login', null, { username, password: password + 'other' }, 401);
  const u = await api('auth/login', null, { username, password });
  await api('players/me', u.tokens.refreshToken, null, 401);
  const refreshed = await api('auth/refresh', null, { refreshToken: u.tokens.refreshToken });
  const token = refreshed.accessToken;
  const me = await api('players/me', token);
  assert.equal(me.id, reg.user.id);
  console.log('PASS register, reject bad password, login, refresh, profile');
  return { token, id: me.id, refresh: u.tokens.refreshToken };
}

async function social(a, b) {
  const put = (data, status) => api('profiles/me', b.token, data, status, 'PUT');
  const name = 'Name_' + b.id.slice(0, 8);
  const search = () => api('profiles?search=' + name.toLowerCase(), a.token);
  const publicPath = 'profiles/' + b.id;
  await api('profiles/me', null, null, 401);
  await api('friends', null, null, 401);
  await api('friends/requests', null, null, 401);
  const fresh = await api('profiles/me', b.token);
  assert.equal(fresh.playerId, b.id);
  assert.equal(fresh.isPublic, false);
  await put({ countryCode: 'bad' }, 400);
  const created = await put({ playerId: a.id, displayName: name, bio: 'hello', countryCode: 'US' });
  assert.equal(created.playerId, b.id);
  assert.equal(created.isPublic, false);
  await api(publicPath, a.token, null, 404);
  assert.deepEqual(await search(), []);
  await put({ isPublic: true });
  const found = (await search())[0];
  assert.equal(found.playerId, b.id);
  assert.equal(found.bio, 'hello');
  assert(!('email' in found) && !('_version' in found));
  assert.equal((await api(publicPath)).countryCode, 'US');
  await put({ bio: 'updated' });
  assert.equal((await api(publicPath)).bio, 'updated');
  assert.equal((await api('profiles/me', b.token)).displayName, name);
  console.log('PASS new, private, published, searchable and updated profile, owner isolation');

  const friends = async u => (await api('friends', u.token)).friends;
  const requests = async u => (await api('friends/requests', u.token)).requests;
  const send = (u, receiverId, status = 201) =>
    api('friends/request', u.token, { receiverId }, status);
  const decide = (u, id, action, status) =>
    api('friends/' + id + '/' + action, u.token, {}, status);
  assert.deepEqual(await friends(a), []);
  await send(a, a.id, 400);
  await send(a, crypto.randomUUID(), 404);
  await api('friends/request', a.token, {}, 400);
  const first = await send(a, found.playerId);
  await send(a, b.id, 409);
  await send(b, a.id, 409);
  assert.deepEqual(await requests(a), []);
  const pending = (await requests(b))[0];
  assert.equal(pending.userId, a.id);
  assert.equal(pending.friendshipId, first.id);
  await decide(a, first.id, 'accept', 404);
  await decide(b, first.id, 'reject');
  assert.deepEqual(await requests(b), []);
  const second = await send(a, b.id);
  assert.notEqual(first.id, second.id);
  await decide(b, first.id, 'accept', 404);
  await decide(b, second.id, 'accept');
  await decide(b, second.id, 'accept', 404);
  await send(b, a.id, 409);
  assert.equal((await friends(a))[0].userId, b.id);
  assert.equal((await friends(b))[0].userId, a.id);
  assert.deepEqual(await requests(b), []);
  await api('friends/' + a.id, b.token, null, 200, 'DELETE');
  assert.deepEqual(await friends(a), []);
  assert.deepEqual(await friends(b), []);
  console.log(
    'PASS friend requests, validation, duplicate and crossed requests, reject, retry, accept, remove'
  );

  await put({ isPublic: false });
  assert.deepEqual(await search(), []);
  await api(publicPath, null, null, 404);
  await api('profiles/me', b.token, null, 204, 'DELETE');
  assert.equal((await api('profiles/me', b.token)).bio, '');
  assert.equal((await put({ displayName: name })).bio, '');
  console.log('PASS unpublish, delete and recreate with no old bio');
}

async function discovery(a, b, table) {
  const id = table.tableId;
  const secret = crypto.randomUUID();
  const hidden = await api('tables', a.token, {
    ...table.config,
    isPrivate: true,
    password: secret,
  });
  const listings = await api('tables', b.token);
  const row = listings.find(t => t.id === id);
  assert.equal(row.playerCount, 0);
  assert.equal(row.maxPlayers, 2);
  assert.equal(row.minBuyIn, 20);
  assert(!listings.some(t => t.id === hidden.tableId));
  assert.equal((await api('tables?tableId=' + id))[0].id, id);
  await api('tables/' + crypto.randomUUID(), b.token, null, 404);
  assert(!JSON.stringify(await api('tables/' + hidden.tableId)).includes(secret));
  await api('tables/' + hidden.tableId + '/join', b.token, { buyIn: 100 }, 403);
  await api('tables/' + hidden.tableId + '/join', b.token, { buyIn: 100, password: secret });
  await api('tables/' + hidden.tableId + '/leave', b.token, {});
  const lobby = await api('lobby/tables?stakes=low&seats_available=2-2&game_type=texas_holdem');
  assert(lobby.tables.some(t => t.id === id && t.seats.available === 2));
  assert(!lobby.tables.some(t => t.id === hidden.tableId));
  assert(!(await api('lobby/tables?stakes=high')).tables.some(t => t.id === id));
  await api('lobby/tables?limit=0', b.token, null, 400);
  await api('tables', a.token, { ...table.config, name: 'Pagination QA' });
  const page = await api('lobby/tables?limit=1');
  assert.equal(page.tables.length, 1);
  assert(page.pagination.hasMore);
  const next = await api('lobby/tables?limit=1&cursor=' + page.pagination.cursor);
  assert.notEqual(page.tables[0].id, next.tables[0].id);
  console.log(
    'PASS cross-player discovery, hidden and password-protected tables, filtering and pagination'
  );
}

async function wallet(u, tableId) {
  const t = u.token;
  const balance = async (amount, held = 0) => {
    const d = await api('wallet/balance', t);
    assert.deepEqual([d.balance, d.pending], [amount, held]);
  };
  await balance(10000);
  await api('wallet/deposit', t, { method: 'bank', amount: -1 }, 400);
  await api('wallet/deposit', t, { method: 'bank', amount: 40 });
  await balance(10040);
  await api('wallet/withdraw', t, { method: 'bank', amount: 40 });
  await balance(10000);
  await api('wallet/buyin', t, { amount: 100, tableId });
  await balance(9900, 100);
  await api('wallet/cashout', t, { tableId, chipAmount: 100 });
  await balance(10000);
  const history = await api('wallet/transactions', t);
  assert(history.transactions.length >= 5);
  console.log('PASS wallet, rejected invalid deposit, deposit/withdraw, hold/release, history');
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function connect(u, table) {
  u.messages = [];
  const socket = (u.socket = new WebSocket(
    host.replace(/^http/, 'ws') + '/?tableId=' + table + '&token=' + u.token,
    { agent, handshakeTimeout: 9000 }
  ));
  socket.on('message', data => {
    const m = JSON.parse(data.toString());
    u.messages.push(m);
    if (m.type === 'error' && m.payload?.error !== 'Identity mismatch')
      console.log('WS error', m.payload?.error);
  });
  await new Promise((ok, no) => {
    socket.on('open', ok);
    socket.on('error', no);
  });
}
async function wait(u, kind) {
  for (let i = 0; i < 120; i++) {
    let m = u.messages.find(x => x.type === kind);
    if (m) return m.payload;
    await pause(50);
  }
  throw Error('Missing ' + kind + '; events: ' + u.messages.map(x => x.type));
}
async function play(players, table) {
  const route = 'tables/' + table;
  const state = () => api(route);
  for (const u of players) await api(route + '/join', u.token, { buyIn: 100 });
  const full = (await api('lobby/tables?seats_available=0-0')).tables.find(t => t.id === table);
  assert(full.isActive && full.seats.occupied === 2);
  let s = await state();
  assert.equal(s.phase, 'pre_flop');
  assert.equal(s.pot, 3);
  const other = players.find(u => u.id !== s.activePlayerId);
  try {
    for (const u of players) await connect(u, table);
    await api(route + '/action', other.token, { action: 'fold' }, 400);
    const cards = await Promise.all(players.map(u => wait(u, 'hole_cards')));
    assert.equal(new Set(cards.flatMap(c => c.cards.map(k => JSON.stringify(k)))).size, 4);
    console.log('PASS two WS connections and four distinct private cards');
    const phases = [];
    for (let i = 0; i < 8; i++) {
      const u = players.find(x => x.id === s.activePlayerId);
      const action = i === 0 ? 'call' : 'check';
      phases.push(s.phase);
      u.messages = [];
      u.socket.send(JSON.stringify({ type: 'player_action', payload: { action, playerId: u.id } }));
      await wait(u, 'action_success');
      await wait(u, 'table_state_update');
      s = await state();
      assert.equal(s.players.reduce((sum, p) => sum + p.chips, 0) + s.pot, 200);
    }
    assert.equal(phases.join(','), 'pre_flop,pre_flop,flop,flop,turn,turn,river,river');
    for (const u of players) {
      const result = await wait(u, 'hand_complete');
      assert.equal(
        result.winners.reduce((sum, p) => sum + p.amount, 0),
        4
      );
    }
    assert.equal(s.phase, 'finished');
    console.log('PASS heads-up showdown, both clients saw payout, 200 chips conserved');
    const dealer = s.gameState.dealerId;
    for (let i = 0; i < 12 && s.phase === 'finished'; i++) {
      await pause(450);
      s = await state();
    }
    assert.equal(s.phase, 'pre_flop');
    assert.notEqual(s.gameState.dealerId, dealer);
    const actor = players.find(p => p.id === s.activePlayerId);
    await api(route + '/action', actor.token, { action: 'fold' });
    s = await state();
    assert.equal(s.phase, 'finished');
    assert.equal(s.pot, 0);
    assert.equal(
      s.players.reduce((sum, p) => sum + p.chips, 0),
      200
    );
    console.log(
      'PASS second hand button rotation, out-of-turn rejection, REST fold and settlement'
    );
  } finally {
    for (const u of players) u.socket?.terminate();
    for (const u of players) await api(route + '/leave', u.token, {});
  }
}
async function extraUser() {
  const username = 'phase' + crypto.randomUUID().slice(0, 10);
  const reg = await api('auth/register', null, {
    username,
    email: username + '@example.invalid',
    password: crypto.randomUUID() + '!Aa2',
  });
  return { token: reg.tokens.accessToken, id: reg.user.id };
}

async function phaseOne(config) {
  const fresh = await Promise.all(Array.from({ length: 9 }, () => extraUser()));
  const balance = async u => {
    const d = await api('wallet/balance', u.token);
    return [d.balance, d.pending];
  };
  const create = async settings =>
    (await api('tables', fresh[0].token, { ...config, ...settings, isPrivate: true })).tableId;
  const table = await create({ maxPlayers: 9, maxBuyIn: 20000, timeBank: 90 });
  const route = 'tables/' + table;
  const join = (u, n, status) => api(route + '/join', u.token, { buyIn: n }, status);
  const state = () => api(route);
  await join(fresh[0], 10001, 400);
  await join(fresh[0], 0, 400);
  const stakes = [41, 82, 120, 160, 200, 240, 280, 320, 360];
  const two = await Promise.allSettled([join(fresh[0], 41), join(fresh[0], 41)]);
  assert.equal(two.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(two.find(r => r.status === 'rejected').reason.message, /409/);
  assert.deepEqual(await balance(fresh[0]), [9959, 41]);
  await join(fresh[1], 82);
  await Promise.all(fresh.slice(2).map((u, i) => join(u, stakes[i + 2])));
  let s = await state();
  assert.equal(s.playerCount, 9);
  assert.equal(s.players.filter(p => p.waiting).length, 7);
  assert(s.players.every(p => !p.holeCards));
  const find = id => fresh.find(u => u.id === id);
  await api(route + '/action', find(s.activePlayerId).token, { action: 'fold' });
  for (let i = 0; i < 24; i++) {
    await pause(300);
    s = await state();
    if (s.gameState.handNumber === 2) break;
  }
  assert.equal(s.gameState.handNumber, 2);
  assert(s.players.every(p => !p.waiting));
  const total = stakes.reduce((x, y) => x + y, 0);
  const shove = async () => {
    const actor = find(s.activePlayerId);
    await api(route + '/action', actor.token, { action: 'all_in' });
    s = await state();
    assert.equal(
      s.players.reduce((n, p) => n + p.chips, s.pot),
      total
    );
    return actor;
  };
  const first = await shove();
  const exit = await api(route + '/leave', first.token, {});
  assert.equal(exit.pending, true);
  for (let i = 0; i < 8 && s.phase !== 'finished'; i++) {
    const actor = find(s.activePlayerId);
    await api(route + '/action', actor.token, { action: 'all_in' });
    s = await state();
  }
  assert.equal(s.phase, 'finished');
  const g = s.gameState;
  assert.equal(g.communityCards.length, 5);
  assert(g.sidePots.length >= 7);
  assert.equal(
    g.winners.reduce((n, w) => n + w.amount, 0),
    total
  );
  for (const pot of g.pots) {
    assert.equal(
      pot.awards.reduce((n, w) => n + w.amount, 0),
      pot.amount
    );
    assert(pot.awards.every(w => pot.eligible.includes(w.playerId)));
  }
  await Promise.all(s.players.map(p => api(route + '/leave', find(p.id).token, {})));
  const balances = await Promise.all(fresh.map(balance));
  assert.equal(
    balances.reduce((sum, [b]) => sum + b, 0),
    90000
  );
  fresh.forEach((u, i) =>
    assert.deepEqual(balances[i], [
      10000 - stakes[i] + (g.winners.find(w => w.playerId === u.id)?.amount ?? 0),
      0,
    ])
  );
  console.log(
    'PASS nine seats, duplicate and unfunded joins, late joiners, deferred all-in exit, layered awards and exact wallet conservation'
  );

  const [a, b] = fresh.slice(2, 4);
  const id = await create({ timeBank: 90 });
  const path = 'tables/' + id;
  const snapshot = () => api(path);
  await api(path + '/join', a.token, { buyIn: 100 });
  await api(path + '/join', b.token, { buyIn: 100 });
  s = await snapshot();
  const actor = find(s.activePlayerId);
  const other = actor === a ? b : a;
  const before = balances[fresh.indexOf(actor)][0];
  const otherBefore = balances[fresh.indexOf(other)][0];
  await connect(actor, id);
  const cards = await wait(actor, 'hole_cards');
  const close = async u => {
    const sock = u.socket;
    const closed = new Promise(resolve => sock.once('close', resolve));
    sock.close();
    await closed;
    for (let n = 0; n < 20; n++) {
      const seat = (await snapshot()).players.find(p => p.id === u.id);
      if (seat?.status === 'disconnected') return;
      await pause(150);
    }
    throw Error('Disconnect not recorded');
  };
  try {
    await close(actor);
    await connect(actor, id);
    assert.deepEqual((await wait(actor, 'hole_cards')).cards, cards.cards);
    assert.equal((await snapshot()).gameState.gameId, s.gameState.gameId);
    assert.deepEqual(await balance(actor), [before - 100, 100]);
    actor.socket.send(JSON.stringify({ type: 'stand_up', payload: { playerId: other.id } }));
    assert.match((await wait(actor, 'error')).error, /identity/i);
    await close(actor);
    // Verify the alarm alone releases chips, before issuing any table request.
    await pause(32000);
    let after;
    for (let i = 0; i < 4; i++) {
      after = await balance(actor);
      if (after[1] === 0) break;
      await pause(2500);
    }
    assert.deepEqual(after, [before - 1, 0]);
    assert.equal((await snapshot()).playerCount, 1);
    const paid = await api('wallet/cashout', other.token, { tableId: id, chipAmount: 9999999 });
    assert.equal(paid.cashedOut, 101);
    await api('wallet/cashout', other.token, { tableId: id, chipAmount: 9999999 }, 409);
    assert.deepEqual(await balance(other), [otherBefore + 1, 0]);
    console.log(
      'PASS private reconnect, socket identity, grace expiry, auto-fold, authoritative payout and duplicate rejection'
    );
  } finally {
    actor.socket?.terminate();
  }
  // An action timeout is separate from the disconnect grace period.
  const timerId = await create({ timeBank: 10 });
  const timerPath = 'tables/' + timerId;
  for (const u of [a, b]) await api(timerPath + '/join', u.token, { buyIn: 100 });
  const opening = await api(timerPath);
  await pause(11000);
  const timedOut = await api(timerPath);
  assert.equal(timedOut.phase, 'finished');
  assert.equal(timedOut.gameState.winners[0].playerId, opening.gameState.bigBlindId);
  for (const u of [a, b]) await api(timerPath + '/leave', u.token, {});
  console.log('PASS action clock auto-folds a silent small blind');
  await Promise.all(fresh.map(u => api('auth/logout', u.token, {})));
}

async function main() {
  await api('players/me', null, null, 401);
  const a = await user(),
    b = await user();
  const table = await api('tables', a.token, {
    name: 'Staging QA',
    gameType: 'texas_holdem',
    bettingStructure: 'no_limit',
    gameFormat: 'cash',
    maxPlayers: 2,
    minBuyIn: 20,
    maxBuyIn: 200,
    smallBlind: 1,
    bigBlind: 2,
  });
  const id = table.tableId;
  assert.ok(id, 'table created');
  await discovery(a, b, table);
  await social(a, b);
  await wallet(a, id);
  await api('wallet/balance', b.token);
  await api('wallet/transfer', a.token, { toPlayerId: b.id, amount: 20 });
  assert.equal((await api('wallet/balance', b.token)).balance, 10020);
  assert.equal((await api('wallet/balance', a.token)).balance, 9980);
  console.log('PASS chip transfer and both balances');
  await play([a, b], id);
  const empty = (await api('tables')).find(t => t.id === id);
  assert.equal(empty.playerCount, 0);
  assert.equal(empty.isActive, false);
  console.log('PASS occupancy after joins and departures');
  for (const u of [a, b]) {
    await api('auth/logout', u.token, {});
    await api('players/me', u.token, null, 401);
    await api('friends', u.token, null, 401);
    await api('profiles/me', u.token, null, 401);
    await api('auth/refresh', null, { refreshToken: u.refresh }, 401);
  }
  console.log('PASS logout invalidates session and refresh');
  await phaseOne(table.config);
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
