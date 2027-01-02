// Opt-in staging benchmark. All identities are synthetic. No configurable host,
// production credentials or financial details. Bound setup and stop on failure.
const WebSocket = require('ws');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { setTimeout: wait } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const origin = 'https://primo-poker-server-staging.alabamamike.workers.dev';
const proxy = process.env.HTTPS_PROXY;
const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
const active = process.argv[2] === 'active';
const usage = { http: 0, connections: 0, frames: 0, pings: 0 };
const edges = new Set();
const recordEdge = value => {
  const colo = value?.match(/-([A-Z]{3})$/)?.[1];
  if (colo) edges.add(colo);
  return colo;
};
const clients = [],
  rooms = [];
const totals = {};
const losses = {};
async function recoverRamp() {
  const lost = clients.filter(u => u.ws.readyState !== WebSocket.OPEN);
  if (!lost.length) return;
  console.log('Ramp socket losses', lost.length, JSON.stringify(losses));
  check(lost.length <= Math.ceil(clients.length * 0.05), 'Excessive losses');
  await parallel(lost, 4, async u => {
    await wait(250 + Math.floor(Math.random() * 500));
    await connect(u, true);
    check((await sync(u, true)).p.syncResult.type === 'full', 'Lost state');
  });
}

function check(ok, why) {
  if (!ok) throw Error(why);
}
async function parallel(items, limit, fn) {
  let cursor = 0,
    error;
  await Promise.all(
    Array.from({ length: Math.min(items.length, limit) }, async () => {
      while (cursor < items.length && !error) {
        const i = cursor++;
        try {
          await fn(items[i], i);
        } catch (e) {
          error = e;
        }
      }
    })
  );
  if (error) throw error;
}
async function api(path, user, body, signal) {
  signal?.throwIfAborted();
  usage.http++;
  const r = await fetch(origin + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      ...(user ? { Authorization: 'Bearer ' + user.token } : {}),
    },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(25000),
  });
  recordEdge(r.headers.get('cf-ray'));
  check(r.ok, 'HTTP ' + r.status + ' ' + path.split('/')[0]);
  const result = await r.json();
  check(result.success, 'Response rejected');
  return result.data;
}
function collect(key, start) {
  (totals[key] ??= []).push(Date.now() - start);
}
function metrics() {
  return Object.fromEntries(
    Object.entries(totals).map(([name, a]) => {
      const sorted = a.slice().sort((a, b) => a - b);
      return [
        name,
        {
          n: a.length,
          p50: sorted[Math.floor(a.length * 0.5)],
          p95: sorted[Math.floor(a.length * 0.95)],
        },
      ];
    })
  );
}
function expect(user, type, send, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const socket = user.ws;
    socket.pendingReplies++;
    function stop() {
      socket.pendingReplies--;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      socket.off('message', read);
      socket.off('close', closed);
    }
    function aborted() {
      stop();
      reject(signal.reason);
    }
    function closed() {
      stop();
      reject(Object.assign(Error('Closed during ' + type), { code: 'SOCKET_CLOSED' }));
    }
    function read(raw) {
      const m = raw.toString() === 'pong' ? { type: 'pong' } : JSON.parse(raw);
      if (m.type === 'error') {
        stop();
        reject(Error('Rejected ' + type));
        return;
      }
      if (m.type !== type) return;
      stop();
      resolve({ payload: m.payload, bytes: raw.length });
    }
    const timer = setTimeout(() => {
      stop();
      reject(Error('Timeout ' + type));
    }, 20000);
    signal?.addEventListener('abort', aborted, { once: true });
    socket.on('message', read);
    socket.once('close', closed);
    if (send) {
      usage.frames++;
      try {
        socket.send(typeof send === 'string' ? send : JSON.stringify(send));
      } catch (error) {
        stop();
        reject(error);
      }
    }
  });
}
async function connect(user, reconnect = false, signal) {
  signal?.throwIfAborted();
  const start = Date.now(),
    room = user.room;
  usage.connections++;
  const ws = (user.ws = new WebSocket(
    origin.replace('https', 'wss') + '/?tableId=' + room.id + '&token=' + user.token,
    { agent, handshakeTimeout: 18000 }
  ));
  ws.pendingReplies = 0;
  ws.once('upgrade', r => { ws.edge = recordEdge(r.headers['cf-ray']); });
  ws.on('error', () => {});
  ws.on('close', (code, reason) => {
    if (!ws.expectedClose && user.ws === ws) {
      losses[code] = (losses[code] ?? 0) + 1;
      user.onLoss?.(code, reason.toString(), Date.now() - start);
    }
  });
  ws.on('message', raw => {
    if (raw.toString() === 'pong') { user.pong = Date.now(); return; }
    const m = JSON.parse(raw);
    if (['error', 'policy_close', 'account_restricted', 'club_access_revoked', 'community_access_revoked'].includes(m.type)) {
      ws.refused = true;
    }
    if (m.type === 'hand_complete') {
      if (user === room.group[0] && room.completed.has(m.payload.gameId) && !active) room.duplicate = true;
      if (active || user === room.group[0]) room.completed.add(m.payload.gameId);
    }
    if (m.type === 'hole_cards' && !user.seated) {
      if (user.pendingJoin) user.pendingJoin.sawCards = true;
      else user.leak = true;
    }
  });
  // The recovery signal owns this replacement through the final state read.
  // Terminate an unfinished upgrade too, without reporting a second loss.
  signal?.addEventListener('abort', () => {
    ws.expectedClose = true;
    ws.terminate();
  }, { once: true });
  const { payload } = await expect(user, 'connection_established', undefined, signal);
  check(payload.playerId === user.id && payload.tableId === room.id, 'Identity or table mismatch');
  ws.verifiedTable = true;
  collect(reconnect ? 'reconnect' : 'connect', start);
}
async function sync(user, compact = false, knownVersion) {
  const start = Date.now();
  const { payload: p, bytes } = await expect(user, 'state_sync_response', {
    type: 'request_state_sync',
    payload: { compact, knownVersion },
  });
  check(
    p.syncResult.type === 'unchanged' ||
      (p.tableState && !JSON.stringify(p.tableState).includes('holeCards')),
    'State privacy'
  );
  collect(compact ? 'compact' : 'sync', start);
  return { p, bytes };
}
async function addRoom(size = active ? 2 : 20) {
  const group = [];
  await parallel(Array.from({ length: size }), 5, async () => {
    const username = 'perf' + randomUUID().replaceAll('-', '').slice(0, 13);
    const reg = await api('auth/register', null, {
      username,
      email: username + '@example.invalid',
      password: randomUUID() + 'aA1!',
    });
    const u = { id: reg.user.id, token: reg.tokens.accessToken, refresh: reg.tokens.refreshToken };
    group.push(u);
    clients.push(u);
  });
  const table = await api('tables', group[0], {
    name: 'Staging capacity ' + randomUUID().slice(0, 8),
    gameType: 'texas_holdem',
    bettingStructure: 'no_limit',
    gameFormat: 'cash',
    maxPlayers: 2,
    minBuyIn: 20,
    maxBuyIn: 200,
    smallBlind: 1,
    bigBlind: 2,
    timeBank: 90,
  });
  const room = { id: table.tableId, group, scripted: new Set(), completed: new Set() };
  rooms.push(room);
  await parallel(group, 4, async u => {
    u.room = room;
    await connect(u);
  });
  return room;
}
async function exercise(room) {
  const pair = room.group.slice(0, 2);
  const path = 'tables/' + room.id;
  for (const u of pair) {
    u.seated = true;
    const start = Date.now();
    await api(path + '/join', u, { buyIn: 100 });
    collect('join', start);
    u.joined = true;
  }
  // A rapid re-buy can land in the standard 3.5 second inter-hand pause.
  let { p } = await sync(pair[0], true);
  for (let retry = 0; active && !p.tableState?.activePlayerId && retry < 6; retry++) {
    await wait(900);
    p = (await sync(pair[0], true)).p;
  }
  const actor = pair.find(u => u.id === p.tableState.activePlayerId);
  check(actor, 'No actor');
  let next = actor;
  if (active) {
    await api(path + '/action', actor, { action: 'raise', amount: 6 });
    next = pair.find(u => u !== actor);
  }
  const start = Date.now();
  const { payload } = await expect(next, 'hand_complete', {
    type: 'player_action',
    payload: { action: 'fold', expectedGameId: p.tableState.gameState.gameId },
  });
  collect('foldToPayout', start);
  if (active) {
    check(payload.gameId === p.tableState.gameState.gameId && !room.scripted.has(payload.gameId),
      'Scripted deal missing or repeated');
    room.scripted.add(payload.gameId);
  }
  const winner = active ? actor : pair.find(u => u !== actor);
  check(payload.refunds?.length === 1 && payload.refunds[0].playerId === winner.id &&
    payload.refunds[0].amount === (active ? 5 : 1), 'Uncalled chips');
  check(payload.pots.length === 1 && payload.pots[0].amount === (active ? 4 : 2) &&
    payload.winners.length === 1 && payload.winners[0].playerId === winner.id &&
    payload.winners[0].amount === payload.pots[0].amount, 'Contested award');
  await settle(room);
  for (const u of pair) {
    u.ws.expectedClose = true;
    u.ws.close();
    await connect(u, true);
  }
}
async function settle(room) {
  const pair = room.group.slice(0, 2);
  for (const u of pair)
    if (u.joined) {
      const start = Date.now();
      await api('tables/' + room.id + '/leave', u, {});
      collect('leave', start);
      u.joined = false;
      u.seated = false;
    }
  const wallets = await Promise.all(pair.map(u => api('wallet/balance', u)));
  check(
    wallets.every(w => w.pending === 0) && wallets.reduce((n, w) => n + w.balance, 0) === 20000,
    'Wallet conservation'
  );
  room.done = true;
}
async function main() {
  const max = Number(process.argv[2]);
  check(active || [100, 200, 500, 1000].includes(max), 'Choose 100, 200, 500 or 1000');
  const tables = Number(process.argv[4] ?? 10);
  if (active) check(Number.isInteger(tables) && tables >= 1 && tables <= 40, 'Select 1 to 40 tables');
  const health = await api('health?probe=' + randomUUID());
  check(health.environment === 'staging' && health.status === 'healthy', 'Staging unavailable');
  console.log('Staging build', health.version);
  let full = 0,
    delta = 0;
  const pulse = setInterval(() => {
    for (const u of clients) if (u.ws?.readyState === 1) u.ws.send('ping');
  }, 18000);
  try {
    if (active) {
      const count = Number(process.argv[3] ?? 12);
      check(Number.isInteger(count) && count >= 2 && count <= 40, 'Select 2 to 40 rounds');
      await parallel(Array.from({ length: tables }), 5, addRoom);
      const start = Date.now();
      for (let round = 1; round <= count; round++) {
        await parallel(rooms, tables, exercise);
        check(
          clients.every(u => u.ws.readyState === 1 && !u.leak),
          'Active socket failure'
        );
      }
      check(totals.foldToPayout?.length === count * tables, 'Incomplete funded run');
      check(!Object.keys(losses).length, 'Unexpected close');
      const timings = metrics();
      if (process.argv[5] === '--launch') {
        for (const [key, budget] of Object.entries({join:2000, leave:2000, reconnect:2000, foldToPayout:1000})) {
          const expected = count * tables * (key === 'foldToPayout' ? 1 : 2);
          check(timings[key]?.n === expected && timings[key].p95 <= budget,
            'Launch latency or sample count outside budget for ' + key + ' ' + JSON.stringify(timings[key]));
        }
      }
      console.log(
        'PASS simultaneous funded tables',
        rooms.length,
        'raise/fold hands',
        count * rooms.length,
        'seconds',
        (Date.now() - start) / 1000,
        JSON.stringify(timings)
      );
      // When a leave takes longer than the inter-hand pause, the seats can
      // be dealt another hand. Require socket, history and rewards to agree.
      // Every scripted hand still has to settle exactly once.
      if (count >= 10) {
        await parallel(clients, 5, async user => {
          const room = user.room;
          const {history, pagination} = await api('players/me/hands?limit=50&tableId=' + room.id, user);
          const ids = new Set(history.map(h => h.gameId));
          check(!pagination.hasMore && history.length === ids.size && ids.size === room.completed.size &&
            [...room.completed].every(id => ids.has(id)), 'History differs from socket settlements');
          check(room.scripted.size === count && [...room.scripted].every(id => ids.has(id)),
            'Missing scripted hand in history');
          for (const h of history) {
            check(h.players.length === 2 && room.group.every(u => h.players.some(p => p.id === u.id)) &&
              h.players.reduce((total, p) => total + p.paid - p.award, 0) === 0, 'Unbalanced hand history');
            if (room.scripted.has(h.gameId)) continue;
            const [a] = h.actions;
            check(h.actions.length === 1 && a.automatic && a.action === 'fold' && a.phase === 'pre_flop' &&
              a.playerId === room.group[0].id && [2, 3].includes(h.pot), 'Unexpected extra hand');
          }
          const board = await api('players/me/challenges', user);
          const weekly = board.objectives.find(o => o.id === 'weekly-hands');
          const seasonal = board.objectives.find(o => o.id === 'season-hands');
          check(board.inventory.filter(c => c.id === 'regular').length === 1, 'Missing daily title');
          if (weekly.startsAt <= start) {
            check(weekly.current === ids.size && weekly.remaining === 0, 'Weekly credit mismatch ' + weekly.current + ' expected ' + ids.size);
            check(board.inventory.filter(c => c.id === 'tidal').length === 1, 'Weekly reward mismatch');
          }
          if (seasonal.startsAt <= start) check(seasonal.current === ids.size, 'Seasonal credit mismatch');
        });
        console.log('PASS exact socket and history reconciliation, scripted hands', count * tables,
          'additional forced exit folds', rooms.reduce((n, room) => n + room.completed.size - count, 0));
        console.log('PASS challenge totals and unique cosmetic rewards across', clients.length, 'funded seats');
      }
      return;
    }
    for (const target of [100, 200, 500, 1000].filter(n => n <= max && (n!==200 || max===200))) {
      await parallel(Array.from({ length: (target - clients.length) / 20 }), 4, addRoom);
      await recoverRamp();
      check(
        clients.length === target && clients.every(u => u.ws.readyState === 1),
        'Unexpected disconnect during ramp'
      );
      console.log('Connected', target);
      // Interleave rooms to model independent tables under load.
      const users = Array.from({ length: 20 }, (_, i) => rooms.map(r => r.group[i])).flat();
      await parallel(users, 32, async u => {
        const first = await sync(u);
        const next = await sync(u, true, first.p.currentVersion);
        check(next.p.syncResult.type === 'unchanged', 'Unexpected version');
        full += first.bytes;
        delta += next.bytes;
      });
      await parallel(rooms, 10, async r => {
        const u = r.group.at(-1);
        u.ws.expectedClose = true;
        u.ws.terminate();
        await connect(u, true);
        const { p } = await sync(u, true);
        check(p.syncResult.type === 'full' && p.isSpectator, 'Reconnect snapshot');
      });
      await wait(5000);
      check(
        clients.every(u => u.ws.readyState === 1 && !u.leak),
        'Unhealthy socket'
      );
      console.log('PASS tier', target, 'aggregate ms', JSON.stringify(metrics()));
    }
    const hold = Date.now();
    await parallel(rooms, 4, exercise);
    await wait(Math.max(0, 30000 - (Date.now() - hold)));
    check(
      clients.every(u => u.ws.readyState === 1 && !u.leak),
      'Disconnect or privacy regression'
    );
    await parallel(clients, 32, u => expect(u, 'heartbeat_ack', { type: 'heartbeat' }));
    console.log(
      'PASS authenticated sockets',
      max,
      'funded seats',
      rooms.length * 2,
      'conserved hands',
      rooms.length,
      'sync byte reduction %',
      Math.round(100 * (1 - delta / full)),
      JSON.stringify(metrics())
    );
  } finally {
    clearInterval(pulse);
    console.log('Unplanned closes by code', JSON.stringify(losses));
    for (const u of clients)
      if (u.ws) {
        u.ws.expectedClose = true;
        u.ws.close();
      }
    await parallel(
      rooms.filter(r => r.group.some(u => u.joined)),
      3,
      settle
    );
    let failed = 0;
    await parallel(clients, 12, async u => {
      try {
        await api('auth/logout', u, {});
      } catch {
        failed++;
      }
    });
    console.log('Closed sessions', clients.length - failed, 'of', clients.length);
    check(!failed, 'Logout failure');
  }
}
module.exports = { api, check, parallel, expect, connect, addRoom, clients, rooms, losses, usage, edges, origin };
if (require.main === module) main()
  .then(() => process.exit(0))
  .catch(e => {
    console.error(
      'FAIL at',
      clients.length,
      'clients',
      e.message.replace(/[^a-zA-Z0-9 .]/g, ' ').slice(0, 80)
    );
    process.exitCode = 1;
  });
