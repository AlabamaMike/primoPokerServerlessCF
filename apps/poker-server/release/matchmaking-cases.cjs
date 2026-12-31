const assert = require('node:assert/strict');
module.exports = async function matchCases({ host, agent, api, extraUser, connect, wait, pause }) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(
      new URL(host).hostname
    )
  );
  const paths = (await api('openapi.json')).paths;
  for (const name of [
    '',
    '/preferences',
    '/quick-seat',
    '/queue',
    '/cancel',
    '/accept',
    '/consolidation',
  ])
    assert(paths['/api/matchmaking' + name][name ? 'post' : 'get'].security[0].bearerAuth);
  const users = await Promise.all(Array.from({ length: 8 }, extraUser));
  const [a, b, c, d, e, f, g, h] = users;
  const stake = 100 + Math.floor(Math.random() * 1500);
  const base = {
    gameType: 'omaha',
    bettingStructure: 'pot_limit',
    maxPlayers: 2,
    smallBlind: stake,
    bigBlind: stake * 2,
    buyIn: 4000,
  };
  const mm = (u, path = '', data = null, status = 200) =>
    api('matchmaking' + (path ? '/' + path : ''), u.token, data, status);
  const table = (t, u, path, data, status = 200) =>
    api('tables/' + t + '/' + path, u.token, data, status);
  const wallet = u => api('wallet/balance', u.token);
  const create = async (p, other = {}) => {
    const { buyIn, ...rules } = p;
    const { tableId } = await api('tables', a.token, {
      ...rules,
      gameFormat: 'cash',
      name: 'Pool ' + crypto.randomUUID().slice(0, 8),
      minBuyIn: buyIn,
      maxBuyIn: buyIn,
      ...other,
    });
    return tableId;
  };
  const join = (t, u) => table(t, u, 'join', { buyIn: 4000 });
  const leave = (t, u) => table(t, u, 'leave', {});
  const conserved = async (...players) => {
    const wallets = await Promise.all(players.map(wallet));
    assert(wallets.every(w => w.pending === 0));
    assert.equal(
      wallets.reduce((s, w) => s + w.balance, 0),
      players.length * 10000
    );
  };
  const balance = async (u, amount) => assert.equal((await wallet(u)).balance, amount);
  const eventually = async (check, why) => {
    for (let i = 0; i < 22; i++) {
      if (await check()) return;
      await pause(1100);
    }
    throw Error(why);
  };
  await api('matchmaking', null, null, 401);
  await api('matchmaking/queue', null, null, 204, 'OPTIONS');
  for (const bad of [
    { buyIn: 1.25 },
    { maxPlayers: 11 },
    { smallBlind: 3, bigBlind: 2 },
    { autoConsolidate: 'yes' },
    { foo: 1 },
  ])
    await mm(a, 'preferences', bad, 400);
  assert.equal((await mm(a, 'preferences', base)).preferences.autoConsolidate, false);
  assert.equal((await mm(a)).preferences.bigBlind, base.bigBlind);
  const hidden = await create(base, { isPrivate: true });
  await mm(a, 'queue', { tableId: hidden }, 404);
  await mm(a, 'quick-seat', { idempotencyKey: crypto.randomUUID() }, 404);
  const first = await create(base),
    second = await create(base);
  await mm(a, 'quick-seat', { idempotencyKey: crypto.randomUUID() }, 404);
  assert.equal((await api('players/me/statistics?period=bad', a.token, null, 400)).field, 'period');
  await api('lobby/tables?occupiedOnly=bad', a.token, null, 400);
  await join(second, b);
  const occupied = await api(
    'lobby/tables?occupiedOnly=true&minStakes=' + base.bigBlind + '&maxStakes=' + base.bigBlind
  );
  assert(
    occupied.tables.some(t => t.id === second) && occupied.tables.every(t => t.seats.occupied > 0)
  );
  const intent = { idempotencyKey: crypto.randomUUID() };
  const seated = await mm(a, 'quick-seat', intent);
  assert.equal(seated.tableId, second);
  assert.equal(seated.state, 'seated');
  assert.deepEqual(await mm(a, 'quick-seat', intent), seated);
  await mm(a, 'quick-seat', { ...intent, preferences: { buyIn: 4010 } }, 409);
  await balance(a, 6000);
  const enqueue = u => mm(u, 'queue', { tableId: second, preferences: base });
  const muted = await api('notifications/preferences', c.token);
  muted.inApp.tables = false;
  await api('notifications/preferences', c.token, muted);
  const WebSocket = require('ws');
  const session = new WebSocket(
    host.replace(/^http/, 'ws') + '/api/notifications/socket',
    ['primo.notifications.v1', c.token],
    { agent, handshakeTimeout: 12000 }
  );
  const events = [];
  session.on('message', m => events.push(JSON.parse(m)));
  session.on('error', () => {});
  const synced = async () => {
    await eventually(
      () => events.some(e => e.type === 'matchmaking_changed' && e.silent && e.kind === 'refresh'),
      'Missing matchmaking sync'
    );
    events.length = 0;
  };
  let two;
  try {
    await eventually(() => events.some(e => e.type === 'notification_sync'), 'Missing sync');
    await mm(c, 'preferences', base);
    await synced();
    const one = (await enqueue(c)).ticket;
    await synced();
    two = (await enqueue(d)).ticket;
    assert.equal(one.position, 1);
    assert.equal(two.position, 2);
    await mm(d, 'cancel', { ticketId: one.ticketId }, 409);
    await balance(c, 10000);
    await leave(second, b);
    const offer = (await mm(c)).ticket;
    assert.equal(offer.state, 'offered');
    assert.equal(offer.tableId, second);
    assert.equal((await table(second, e, 'join', { buyIn: 4000 }, 409)).code, 'SEAT_HELD');
    const listing = (
      await api('lobby/tables?minStakes=' + base.bigBlind + '&maxStakes=' + base.bigBlind)
    ).tables.find(r => r.id === second);
    assert.equal(listing.waitingList, 2);
    assert.equal(listing.seats.available, 0);
    assert(!/members|holdId|matchKey/.test(JSON.stringify(listing)));
    await connect(e, second);
    try {
      await wait(e, 'table_state_update');
      e.socket.send(JSON.stringify({ type: 'reserve_seat', payload: { seatIndex: 0 } }));
      assert.equal((await wait(e, 'seat_unavailable')).code, 'SEAT_HELD');
    } finally {
      e.socket.close();
    }
    await synced();
    assert(!(await api('notifications', c.token)).items.some(n => n.kind === 'seat_offered'));
    await mm(c, 'cancel', { ticketId: one.ticketId });
    await mm(c, 'accept', { ticketId: one.ticketId }, 409);
    await synced();
    console.log(
      'PASS preference, queue and cancel socket updates, muted seat offer excluded from stored inbox'
    );
  } finally {
    session.close();
  }
  assert.equal((await mm(d)).ticket.state, 'offered');

  const claimed = await mm(d, 'accept', { ticketId: two.ticketId });
  assert.equal(claimed.tableId, second);
  assert.deepEqual(await mm(d, 'accept', { ticketId: two.ticketId }), claimed);
  await eventually(
    async () =>
      (await api('notifications', d.token)).items.some(
        v => v.kind === 'seat_offered' && v.ref === second
      ),
    'Seat notification was not delivered'
  );
  await leave(second, a);
  await leave(second, d);
  await conserved(a, b, c, d);
  assert.notEqual(first, second);
  console.log(
    'PASS Quick Seat preferences, private exclusion, busiest compatible table, FIFO priority, offer handoff and replay-safe funding'
  );
  const race = { ...base, smallBlind: stake + 1, bigBlind: stake * 2 + 2 };
  const last = await create(race);
  await join(last, c);
  const reports = await Promise.all(
    [a, b].map(async u => {
      const call = await fetch(host + '/api/matchmaking/quick-seat', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + u.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: crypto.randomUUID(), preferences: race }),
      });
      const data = await call.json();
      if (call.ok) assert.equal(data.data.tableId, last);
      else assert.equal(data.error.code, 'NO_MATCH');
      return { u, status: call.status };
    })
  );
  assert.deepEqual(reports.map(r => r.status).sort(), [200, 404]);
  await leave(last, reports.find(r => r.status === 200).u);
  await leave(last, c);
  await conserved(a, b, c, d);
  console.log(
    'PASS competing Quick Seat requests take the final seat once, socket reservations respect offers'
  );
  const scheduled = { ...base, smallBlind: stake + 2, bigBlind: stake * 2 + 4 };
  // Both queue writes and the balance check must complete before the schedule.
  const startsAt = Date.now() + 15000;
  for (const u of [e, f]) {
    const s = await mm(u, 'queue', { startsAt, preferences: scheduled });
    assert.equal(s.ticket.state, 'scheduled');
    await balance(u, 10000);
  }
  let offered;
  await eventually(async () => {
    offered = (await mm(e)).ticket;
    return offered?.state === 'offered';
  }, 'scheduled pair did not receive an offer');
  assert(Date.now() >= startsAt);
  const peer = (await mm(f)).ticket;
  assert.equal(peer.tableId, offered.tableId);
  await balance(e, 10000);
  await Promise.all([
    mm(e, 'accept', { ticketId: offered.ticketId }),
    mm(f, 'accept', { ticketId: peer.ticketId }),
  ]);
  await leave(peer.tableId, e);
  await leave(peer.tableId, f);
  await conserved(e, f);
  const retired = await api('lobby/tables?minStakes='+scheduled.bigBlind+'&maxStakes='+scheduled.bigBlind);
  assert(!retired.tables.some(t=>t.id===peer.tableId));
  await mm(e, 'quick-seat', { idempotencyKey: crypto.randomUUID(), preferences: scheduled }, 404);
  console.log(
    'PASS scheduled interest opens one shared public table with no wallet changes until acceptance'
  );
  const merge = { ...base, smallBlind: stake + 3, bigBlind: stake * 2 + 6 };
  const destination = await create(merge),
    source = await create(merge);
  await join(destination, g);
  const readSeat = async (u, id) => (await api('matchmaking?tableId=' + id, u.token)).currentSeat;
  const idleSeat = await readSeat(g, destination);
  assert.equal(idleSeat.state, 'seated');
  assert(idleSeat.expiresAt > Date.now() + 90000);
  await join(source, h);
  // An existing viewer at the destination must not count as arrival.
  const observer = { token: h.token };
  await connect(observer, destination);
  await wait(observer, 'table_state_update');
  await connect(h, source);
  try {
    await wait(h, 'table_state_update');
    h.socket.close();
    await eventually(async () => {
      const { currentSeat, serverTime } = await api('matchmaking?tableId=' + source, h.token);
      return currentSeat.state === 'disconnected' && currentSeat.expiresAt > serverTime &&
        currentSeat.expiresAt <= serverTime + 31000;
    }, 'missing disconnect grace');
    await connect(h, source);
    await wait(h, 'table_state_update');
    assert.equal((await readSeat(h, source)).expiresAt, null);
    await mm(g, 'consolidation', { tableId: source, enabled: true }, 409);
    const consent = async u =>
      (await api('matchmaking?tableId=' + source, u.token)).consolidation.enabled;
    assert.equal(await consent(g), null);
    assert.equal(await consent(h), false);
    await mm(h, 'consolidation', { tableId: source, enabled: true });
    assert.equal(await consent(h), true);
    let moved;
    await eventually(async () => {
      moved = (await mm(h)).lastMatch;
      return moved?.state === 'seated';
    }, 'opt-in consolidation incomplete');
    const pending = (await mm(h)).currentSeat;
    assert.equal(pending.state, 'awaiting_arrival');
    assert.equal(pending.seatIndex, moved.seatIndex);
    assert.equal(pending.tableId, destination);
    assert(pending.expiresAt > Date.now());
    assert.equal((await readSeat(h, source)).state, 'absent');
    assert.equal(moved.sourceTableId, source);
    assert.equal(moved.tableId, destination);
    assert.equal((await api('tables/' + source, h.token)).playerCount, 0);
    const notification = await wait(h, 'table_moved');
    assert.equal(notification.tableId, destination);
    await pause(4500);
    const arrival = await api('tables/' + destination, h.token);
    assert.equal(arrival.playerCount, 2);
    const transferred = arrival.players.find(p => p.id === h.id);
    assert.equal(transferred.position, moved.seatIndex);
    assert.equal(transferred.seatIndex, moved.seatIndex);
    assert.equal(transferred.awaitingArrival, true);
    assert.equal(transferred.currentBet, 0);
    assert.equal(transferred.chips, 4000);
    assert.equal(arrival.isActive, false);
    assert.equal(arrival.handNumber, 0);
    assert(!observer.messages.some(m=>m.type==='hole_cards'));
    console.log('PASS seat consent readback, arrival seat index and no blind or cards on an old spectator socket');
    h.socket.close();
    await connect(h, destination);
    await wait(h, 'hole_cards');
    assert((await api('tables/' + destination, h.token)).isActive);
    assert.deepEqual((await mm(h)).currentSeat, {
      tableId: destination, state: 'seated', seatIndex: moved.seatIndex, expiresAt: null,
    });
    await balance(h, 6000);
    await leave(destination, h);
    await leave(destination, g);
    await conserved(g, h);
    console.log(
      'PASS automatic opt-in consolidation, same stakes, original hold settled, destination funded and chips conserved'
    );
  } finally {
    observer.socket.close();
    h.socket.close();
  }
  // Miss a second move and let the arrival clock run alongside the offer expiry test.
  const late = await extraUser();
  await join(destination, g);
  await join(source, late);
  await connect(late, source);
  let receipt;
  try {
    await wait(late, 'table_state_update');
    await mm(late, 'consolidation', { tableId: source, enabled: true });
    await eventually(async () => {
      const status = await mm(late);
      receipt = status.lastMatch;
      return status.currentSeat?.state === 'awaiting_arrival';
    }, 'missing arrival deadline');
    assert.equal(receipt.state, 'seated');
    assert.equal(receipt.tableId, destination);
    await leave(destination, g);
    await conserved(g, h);
  } finally {
    late.socket.close();
  }
  const before = await wallet(c);
  const expiry = (await mm(c, 'queue', { tableId: first, preferences: { buyIn: 4000 } })).ticket;
  assert.equal(expiry.state, 'offered');
  return async () => {
    await pause(Math.max(0, expiry.expiresAt - Date.now() + 1500));
    const expired = await mm(late);
    assert.deepEqual(expired.lastMatch, receipt);
    assert.deepEqual(expired.currentSeat, {
      tableId: destination, state: 'absent', seatIndex: null, expiresAt: null,
    });
    await conserved(late);
    console.log('PASS missed arrival releases wallet and live seat without rewriting receipt');
    assert.equal((await mm(c)).ticket, null);
    await mm(c, 'accept', { ticketId: expiry.ticketId }, 409);
    const after = await wallet(c);
    assert.deepEqual([before.balance, before.pending], [after.balance, after.pending]);
    console.log('PASS unclaimed offer expires, late acceptance rejected and wallet unchanged');
  };
};
