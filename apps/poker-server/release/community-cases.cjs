const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { setTimeout: sleep } = require('node:timers/promises');
module.exports = async function communityCases({ origin, request, register }) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(origin.hostname)
  );
  const [a, b, c, d, e] = await Promise.all(Array.from({ length: 5 }, register));
  const api = (path, ...args) => request('community' + path, ...args);
  const balance = u => request('wallet/balance', u);
  const sockets = [];
  async function watch(id, u, status = 101) {
    const ws = new WebSocket(
      origin.origin.replace(/^http/, 'ws') + '/?tableId=' + id + '&token=' + u.token,
      { handshakeTimeout: 12000 }
    );
    sockets.push(ws);
    ws.frames = [];
    ws.closed = new Promise(ok => ws.once('close', (code, reason) => {
      ws.closeReason = reason.toString();
      ok(code);
    }));
    ws.on('message', raw => ws.frames.push(JSON.parse(raw)));
    return new Promise((ok, no) => {
      ws.once('open', () => (status === 101 ? ok(ws) : no(Error('Unexpected access'))));
      ws.once('unexpected-response', (req, res) => {
        res.destroy();
        req.destroy();
        res.statusCode === status ? ok() : no(Error('WS ' + res.statusCode));
      });
      ws.on('error', () => no(Error('Community WS error')));
    });
  }
  async function briefing(ws) {
    ws.send(JSON.stringify({ type: 'spectator_briefing', payload: {} }));
    for (let i = 0; i < 80; i++) {
      const r = ws.frames.find(f => f.type === 'spectator_briefing');
      if (r) {
        assert(!ws.frames.some(f => f.type === 'hole_cards'));
        assert(
          !/holeCards|deck|sealed|password|envelopes|sessionId|email|socketId/.test(
            JSON.stringify(r.payload)
          )
        );
        return r.payload;
      }
      await sleep(100);
    }
    throw Error('Missing spectator briefing');
  }
  await api('', null, null, 401);
  await api('', null, null, 204, 'OPTIONS');
  for (const u of [b, c, d]) {
    const invite = await request('friends/request', a, { receiverId: u.id }, 201);
    await request('friends/' + invite.id + '/accept', u, {});
  }
  const { id: groupId } = await api('/groups', a, { name: 'Friday poker' });
  const group = '/groups/' + groupId;
  const invite = (users, role = 'player', status = 200) =>
    api(group + '/invite', a, { playerIds: users.map(u => u.id), role }, status);
  await invite([b, e], 'player', 409);
  assert.equal((await api(group, a)).members.length, 1);
  const tickets = (await invite([b, d])).invitations;
  const ticket = (list, u) => ({ ticket: list.find(t => t.player === u.id).ticket });
  await api(group + '/revoke', a, ticket(tickets, d));
  await api(group + '/accept', d, ticket(tickets, d), 404);
  await api(group + '/accept', b, ticket(tickets, b));
  await api(group + '/invite', b, { playerIds: [d.id] }, 403);
  const guests = (await invite([c, d], 'viewer')).invitations;
  await api(group + '/accept', d, ticket(tickets, d), 409);
  for (const u of [c, d]) await api(group + '/accept', u, ticket(guests, u));
  assert.equal((await api(group, b)).members.length, 4);
  const night = { groupId, name: 'Friends only' };
  const year = new Date().getUTCFullYear() + (new Date().getUTCMonth() >= 2 ? 1 : 0);
  const schedule = {
    frequency: 'weekly',
    firstLocal: year + '-03-05T19:00',
    endsOn: year + '-03-19',
    timeZone: 'America/New_York',
  };
  await api('/nights', a, { ...night, schedule: { ...schedule, timeZone: 'Invalid/Zone' } }, 400);
  const series = await api('/nights', a, { ...night, schedule });
  assert.equal(series.occurrences.length, 3);
  assert.equal(
    series.occurrences[2].startsAt - series.occurrences[0].startsAt,
    (14 * 24 - 1) * 3600000
  );
  const route = '/games/' + series.occurrences[0].id;
  await api(route + '/open', b, {}, 409);
  const change = { revision: 1, firstLocal: year + '-03-06T19:00', timeZone: 'Asia/Tokyo' };
  await api(route + '/move', b, change, 403);
  const moved = await api(route + '/move', a, change);
  assert.equal(new Date(moved.starts).getUTCHours(), 10);
  await api(route + '/move', a, change, 409);
  await api(route + '/cancel', a, { revision: 2 });
  await api(route + '/open', a, {}, 409);
  assert.equal(
    (await api('/games/' + series.occurrences[1].id, b)).starts,
    series.occurrences[1].startsAt
  );
  console.log(
    'PASS friend groups, atomic invites, revoked tickets, DST, stale edits and single-occurrence rescheduling'
  );
  const create = async (section, user, data) =>
    '/games/' + (await api('/' + section, user, data)).occurrences[0].id;
  const now = await create('nights', a, night);
  await api(now, e, null, 404);
  const open = (path, u, status) => api(path + '/open', u, {}, status);
  await open(now, c, 409);
  const { tableId: id } = await open(now, a);
  assert.equal((await open(now, b)).tableId, id);
  const table = 'tables/' + id;
  await request(table, null, null, 404);
  await request(table, e, null, 404);
  await watch(id, e, 404);
  assert(!(await request('tables', null)).some(t => t.id === id));
  await request(table + '/join', c, { buyIn: 100 }, 403);
  try {
    const viewer = await watch(id, c);
    viewer.send(JSON.stringify({ type: 'reserve_seat', payload: { seatIndex: 1 } }));
    viewer.send(JSON.stringify({ type: 'join_table', payload: { buyIn: 100 } }));
    const other = await watch(id, d);
    for (const u of [a, b]) await request(table + '/join', u, { buyIn: 100 });
    const state = await request(table, a);
    assert(state.isActive);
    assert.equal(state.config.isPrivate, true);
    assert.equal(state.config.requiresPassword, false);
    assert(!('password' in state.config));
    const chat = message => viewer.send(JSON.stringify({ type: 'chat_message', payload: { message } }));
    chat('hello during');
    assert.equal((await briefing(viewer)).boards[0].seats.length, 2);
    const rejected = viewer.frames.filter(m => m.payload?.code === 'SPECTATOR_ONLY');
    assert.equal(rejected.length, 2);
    for (const { payload } of rejected) {
      assert.equal(payload.success, false);
      assert.equal(payload.error, 'Watch only');
      assert(Number.isInteger(payload.stateVersion));
    }
    assert(viewer.frames.some(m => m.payload?.code === 'SPECTATOR_CHAT_DISABLED'));
    await request(table + '/action', state.activePlayerId === a.id ? a : b, { action: 'fold' });
    chat('hello between');
    for (let i = 0; i < 30 && !other.frames.some(f => f.type === 'chat_message'); i++)
      await sleep(100);
    assert.deepEqual(other.frames.filter(f => f.type === 'chat_message').map(f => f.payload.message), ['hello between']);
    viewer.close();
    await Promise.race([viewer.closed, sleep(3000)]);
    const again = await watch(id, c);
    assert.equal((await briefing(again)).recent.length, 1);
    await api(group + '/revoke', a, ticket(guests, c));
    assert.equal(await Promise.race([again.closed, sleep(35000, 0, { ref: false })]), 4003);
    assert(again.frames.some(f => f.type === 'community_access_revoked'));
    assert.equal(again.closeReason, 'Community access revoked');
    await request(table, c, null, 404);
    await request('blocks', d, { blockedId: a.id });
    for (let i = 0; i < 60 && !other.frames.some(f => f.type === 'community_access_revoked'); i++)
      await sleep(100);
    assert(other.frames.some(f => f.type === 'community_access_revoked'));
    assert.equal(await Promise.race([other.closed, sleep(35000, 0, { ref: false })]), 4003);
    await api(now, d, null, 404);
    await invite([d], 'viewer', 409);
    for (const u of [a, b]) await request(table + '/leave', u, {});
    await request(table + '/close', a, {});
    assert.equal((await balance(a)).balance + (await balance(b)).balance, 20000);
    await api(group + '/archive', a, {});
  } finally {
    for (const ws of sockets) if (ws.readyState === 1) ws.terminate();
  }
  console.log(
    'PASS private home game, spectator-only access, live revocation, blocks, reconnect, recap and wallet conservation'
  );
  const club = async (u, name) => (await request('clubs', u, { name })).id;
  const clubId = await club(a, 'Home side'),
    opponentId = await club(b, 'Away side');
  await request('clubs/' + clubId + '/invite', a, { playerId: c.id });
  await request('clubs/' + clubId + '/accept', c, {});
  const tournament = { name: 'Club cup', maxPlayers: 2, buyIn: 20, bigBlind: 20, handsPerLevel: 1 };
  const data = { clubId, opponentId, tournament };
  await api('/competitions', c, data, 403);
  const solo = await create('competitions', a, { clubId, tournament });
  const single = 'tournaments/' + (await open(solo, a)).tableId;
  assert.equal((await request('clubs/' + clubId + '/archive', a, {}, 409)).code, 'CLUB_GAMES_OPEN');
  await request(single + '/register', c, {});
  assert.equal((await balance(c)).pending, 20);
  await request(single + '/cancel', a, {});
  assert.equal((await balance(c)).pending, 0);
  const challenge = await create('competitions', a, data);
  await api(challenge, e, null, 404);
  await api(challenge + '/approve', a, { revision: 1 }, 403);
  await open(challenge, a, 409);
  assert((await api('', b)).games.some(g => g.canRespond && challenge.endsWith(g.id)));
  await api(challenge + '/approve', b, { revision: 1 });
  await api(challenge + '/approve', b, { revision: 1 }, 409);
  await open(challenge, b, 403);
  const match = (await open(challenge, a)).tableId;
  const tour = 'tournaments/' + match,
    room = 'tables/' + match;
  await request(tour, e, null, 404);
  await request(tour + '/register', e, {}, 404);
  await request(tour + '/cancel', b, {}, 403);
  assert(
    !(await request('tournaments?status=registering', null)).tournaments.some(r => r.id === match)
  );
  await request(tour + '/register', a, {});
  await request(tour + '/register', c, {}, 409);
  await request(tour + '/register', b, {});
  for (let i = 0; i < 50; i++) {
    const state = await request(room, b);
    if (state.tournament.status === 'completed') break;
    if (state.activePlayerId)
      await request(room + '/action', state.activePlayerId === a.id ? a : b, { action: 'all_in' });
    else await sleep(400);
  }
  const final = await request(tour, b);
  assert.equal(final.status, 'completed');
  assert.deepEqual(
    final.standings.map(s => s.points),
    [2, 1]
  );
  assert.deepEqual(
    final.standings.map(s => s.prizes),
    [40, 0]
  );
  assert.equal(
    final.finishes.reduce((n, f) => n + f.prize, 0),
    40
  );
  assert.deepEqual((await api(challenge, c)).summary.standings, final.standings);
  assert.equal((await balance(a)).balance + (await balance(b)).balance, 20000);
  for (const u of [a, b, c]) assert.equal((await balance(u)).pending, 0);
  console.log(
    'PASS club refund, independent approval, private tournament, balanced team slots, standings and exact payout'
  );
};
