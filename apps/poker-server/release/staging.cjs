const WebSocket = require('ws'),
  { HttpsProxyAgent } = require('https-proxy-agent'),
  assert = require('node:assert/strict');
const host =
  process.argv[2] === 'stage'
    ? 'https://primo-poker-server-staging.alabamamike.workers.dev'
    : 'http://127.0.0.1:8794';
const agent =
  host.startsWith('https') && process.env.HTTPS_PROXY
    ? new HttpsProxyAgent(process.env.HTTPS_PROXY)
    : undefined;
async function api(route, token, body, status = 200) {
  const target = new URL(host + '/api/' + route);
  const res = await new Promise((ok, fail) => {
    const req = require(target.protocol.slice(0, -1)).request(
      target,
      {
        agent,
        method: body ? 'POST' : 'GET',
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
  let out;
  try {
    out = JSON.parse(res[1]);
  } catch {
    throw Error(route + ' status ' + res[0] + ' non-json ' + res[1].slice(0, 75));
  }
  if (res[0] !== status || (status === 200 && !out.success))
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
    if (m.type === 'error') console.log('WS error', m.payload?.error);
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
  await wallet(a, id);
  await api('wallet/balance', b.token);
  await api('wallet/transfer', a.token, { toPlayerId: b.id, amount: 20 });
  assert.equal((await api('wallet/balance', b.token)).balance, 10020);
  assert.equal((await api('wallet/balance', a.token)).balance, 9980);
  console.log('PASS chip transfer and both balances');
  await play([a, b], id);
  for (const u of [a, b]) {
    await api('auth/logout', u.token, {});
    await api('players/me', u.token, null, 401);
    await api('auth/refresh', null, { refreshToken: u.refresh }, 401);
  }
  console.log('PASS logout invalidates session and refresh');
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
