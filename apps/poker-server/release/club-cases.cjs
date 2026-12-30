const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { setTimeout: sleep } = require('node:timers/promises');
module.exports = async function clubCases({ origin, request, staff, roles, register }) {
  const { admin, finance, moderator, auditor } = roles;
  const [a, b, c, d, outsider] = await Promise.all(Array.from({ length: 5 }, () => register()));
  const name = 'QA Club ' + crypto.randomUUID().slice(0, 6);
  await request('clubs', null, null, 401);
  await request('clubs', a, { name: 'x' }, 400);
  const club = await request('clubs', a, { name, description: 'Home league' });
  const id = club.id,
    route = 'clubs/' + id;
  const op = (action, user, data = {}, status = 200) =>
    request(route + '/' + action, user, data, status);
  const lobby = u => request(route, u);
  const player = u => ({ playerId: u.id });
  const wallet = u => request('wallet/balance', u);
  const items = async u => (await request('notifications', u)).items;
  const has = async (u, kind) => (await items(u)).some(i => i.ref === id && i.kind === kind);
  assert.equal((await lobby(a)).joinCode, club.joinCode);
  await request(route, outsider, null, 404);
  await op('update', a, { name, description: 'Friday night' });
  await op('invite', a, player(b));
  assert(await has(b, 'club_invite'));
  await request(route, b, null, 404);
  await op('accept', b);
  assert.equal((await lobby(b)).joinCode, undefined);
  assert.equal((await lobby(b)).stamp, undefined);
  await op('role', b, { ...player(a), role: 'owner' }, 403);
  await op('role', a, { ...player(b), role: 'manager' });
  await op('invite', b, player(c));
  await op('decline', c);
  const { joinCode } = await op('rotate-code', b);
  await request('clubs/join', c, { code: club.joinCode }, 404);
  await request('clubs/join', c, { code: joinCode });
  await request('clubs/join', c, { code: joinCode }, 409);
  assert((await lobby(b)).requests.some(r => r.playerId === c.id && r.state === 'pending'));
  await op('approve', b, player(c));
  await op('role', a, { ...player(c), role: 'moderator' });
  await op('update', c, { name }, 403);
  await op('remove', c, player(b), 403);
  await request('clubs/join', d, { code: joinCode });
  await op('reject', c, player(d));
  await op('invite', c, player(d));
  await op('accept', d);
  assert.equal((await request('clubs', d)).clubs[0].state, 'active');
  assert.equal((await lobby(d)).history, undefined);
  await op('announce', d, { message: 'Forbidden' }, 403);
  await op('announce', b, { message: 'Registration open' });
  assert(await has(d, 'club_announcement'));
  const report = await op('report', d, { message: 'Private test evidence' });
  assert(!JSON.stringify(await lobby(a)).includes('Private test evidence'));
  await staff('clubs', finance, null, 403);
  assert((await staff('clubs?id=' + id, auditor))[0].reports === 1);
  assert((await staff(route, moderator)).reports[0].message === 'Private test evidence');
  await staff(route, moderator, { action: 'suspend', reason: 'Test suspension' }, 403);
  await staff(route, admin, { action: 'resolve', reason: 'Test resolution', reportId: report.id });
  assert((await staff(route, admin)).reports[0].resolved);
  console.log(
    'PASS club ownership, member roles, invitations, code rotation, approvals, announcements and private reports'
  );

  const config = {
    name,
    clubId: id,
    gameType: 'texas_holdem',
    gameFormat: 'cash',
    bettingStructure: 'no_limit',
    maxPlayers: 2,
    minBuyIn: 20,
    maxBuyIn: 200,
    smallBlind: 1,
    bigBlind: 2,
    timeBank: 90,
  };
  assert.equal((await request('tables', d, config, 403)).code, 'CLUB_FORBIDDEN');
  assert.equal(
    (await request('tables', a, { ...config, password: 'invalid' }, 400)).code,
    'CLUB_PASSWORD_UNSUPPORTED'
  );
  const { tableId } = await request('tables', b, config);
  const table = 'tables/' + tableId;
  await request(table, null, null, 404);
  assert.equal(
    (await request('notifications/watch', c, { tableId, enabled: true }, 404)).code,
    'TABLE_UNAVAILABLE'
  );
  assert.equal(
    (await request('notifications/invite', b, { tableId, playerId: c.id }, 404)).code,
    'TABLE_UNAVAILABLE'
  );
  await request(table, outsider, null, 404);
  await request(table + '/seats', outsider, null, 404);
  await request(table + '/join', outsider, { buyIn: 100 }, 404);
  await request(table + '/action', outsider, { action: 'fold' }, 404);
  assert.equal((await request(table, a)).clubId, id);
  assert.equal((await request(table + '/seats', a)).maxSeats, 2);
  assert(!(await request('tables', null)).some(t => t.id === tableId));
  assert(!(await request('lobby/tables?search=' + encodeURIComponent(name), null)).tables.length);
  assert((await lobby(a)).tables.some(t => t.id === tableId));
  assert(await has(c, 'club_game'));
  const sockets = [];
  function connect(u, expected) {
    const ws = new WebSocket(
      origin.origin.replace(/^http/, 'ws') + '/?tableId=' + tableId + '&token=' + u.token,
      { handshakeTimeout: 12000 }
    );
    sockets.push(ws);
    ws.frames = [];
    ws.closed = new Promise(resolve => ws.once('close', resolve));
    ws.on('message', r => ws.frames.push(JSON.parse(r)));
    return new Promise((ok, no) => {
      ws.once('open', () => (expected === 101 ? ok(ws) : no(Error('Unexpected club access'))));
      ws.once('unexpected-response', (req, res) => {
        res.destroy();
        req.destroy();
        if (res.statusCode === expected) ok();
        else no(Error('Club WS status ' + res.statusCode));
      });
      ws.on('error', () => no(Error('Club socket failed')));
    });
  }
  try {
    await connect(outsider, 404);
    const spectator = await connect(d, 101);
    const inbox = new WebSocket(
      origin.origin.replace(/^http/, 'ws') + '/api/notifications/socket',
      ['primo.notifications.v1', d.token]
    );
    sockets.push(inbox);
    const frames = [];
    inbox.on('message', data => frames.push(JSON.parse(data)));
    inbox.on('error', () => {});
    async function received(test) {
      for (let i = 0; i < 100; i++) {
        if (frames.some(test)) return;
        await sleep(80);
      }
      throw Error('Missing club notification');
    }
    await received(m => m.type === 'notification_sync');
    await op('update',a,{name:'Updated club'});
    await received(m=>m.type==='club_changed'&&m.action==='update'&&m.clubId===id&&m.silent);
    await op('update',a,{name});
    await op('role', a, { ...player(d), role: 'moderator' });
    await received(m => m.type === 'club_changed' && m.action === 'role' && m.clubId === id);
    frames.length = 0;
    await op('role', a, { ...player(d), role: 'member' });
    await received(m => m.type === 'club_changed' && m.action === 'role' && m.silent);
    assert((await lobby(b)).members.find(p => p.playerId === d.id).isOnline);
    for (const u of [a, c]) await request(table + '/join', u, { buyIn: 100 });
    assert.equal((await wallet(c)).pending, 100);
    const state = await request(table, b);
    assert(state.isActive);
    assert.deepEqual((await request(table + '/seats', a)).availableSeats, []);
    assert.equal((await lobby(b)).tables[0].inputs, undefined);
    await request(table + '/close', b, {}, 409);
    assert.equal((await op('archive', a, {}, 409)).code, 'CLUB_GAMES_OPEN');
    await request(table + '/action', a.id === state.activePlayerId ? a : c, { action: 'fold' });
    assert(!spectator.frames.some(m => m.type === 'hole_cards'));
    await request(table + '/leave', c, {});
    await request(table + '/leave', a, {});
    assert(await has(b, 'club_seat'));
    const board = await request(route + '/leaderboard', a);
    assert.equal(
      board.leaderboard.reduce((n, r) => n + r.cashNet, 0),
      0
    );
    assert.equal((await request('players/me/statistics', a)).statistics[0].handsPlayed, 0);
    const stats='players/me/statistics/advanced';
    assert.equal((await request(stats,a)).summary.handsPlayed,0);
    assert.equal((await request(stats+'?scope=club',a)).summary.handsPlayed,1);
    assert.equal((await request(stats+'?scope=all',a)).summary.handsPlayed,1);
    assert.equal((await request(stats+'?scope=club',b)).summary.handsPlayed,0);
    console.log('PASS club statistics opt-in and spectator isolation');
    assert.equal(board.leaderboard.filter(r => r.handsPlayed === 1).length, 2);
    assert.equal((await wallet(a)).balance + (await wallet(c)).balance, 20000);
    assert((await op('ban', b, player(d))).synchronized);
    assert.equal(await Promise.race([spectator.closed, sleep(35000, 0, { ref: false })]), 4003);
    assert(spectator.frames.some(m => m.type === 'club_access_revoked'));
    await received(m => m.type === 'club_changed' && m.action === 'ban');
    await request('clubs/join', d, { code: joinCode }, 404);
    await request(table, d, null, 404);
    await op('unban', b, player(d));
    await received(m=>m.type==='club_changed'&&m.action==='unban'&&m.clubId===id);
    await request(route,d,null,404);
    await op('invite', b, player(d));
    await op('accept', d);
    await request(table + '/join', d, { buyIn: 50 });
    await op('remove', c, player(d));
    await received(
      m => m.type === 'club_changed' && m.action === 'remove' && Number.isInteger(m.unread)
    );
    assert.equal((await wallet(d)).pending, 0);
    assert.equal((await wallet(d)).balance, 10000);
  } finally {
    for (const socket of sockets) if (socket.readyState === 1) socket.terminate();
  }
  console.log(
    'PASS club-only discovery, seats, action and socket privacy, live expulsion, cash standings and settlement'
  );
  const event = await request('tournaments', a, {
    name,
    clubId: id,
    maxPlayers: 3,
    buyIn: 100,
    startsAt: new Date(Date.now() + 240000).toISOString(),
  });
  const tour = 'tournaments/' + event.id;
  await request(tour, outsider, null, 404);
  await request(tour + '/register', outsider, {}, 404);
  assert(
    !(await request('tournaments?status=registering', null)).tournaments.some(
      t => t.id === event.id
    )
  );
  for (const u of [a, b]) await request(tour + '/register', u, {});
  assert((await lobby(c)).tournaments.some(t => t.id === event.id && t.registered === 2));
  assert.equal((await request(tour, b)).canManage, true);
  assert.equal((await request(tour + '/registrations', c)).canManage, false);
  assert.equal((await lobby(c)).tournaments.find(t => t.id === event.id).canManage, false);
  assert.equal((await lobby(b)).tournaments.find(t => t.id === event.id).canManage, true);
  assert.equal((await request(tour + '/pause', c, {}, 403)).code, 'CLUB_FORBIDDEN');
  await request(tour + '/pause', b, {});
  await request(tour + '/resume', b, {});
  await request(table + '/join', c, { buyIn: 100 });
  const review = await staff(route, admin);
  assert(!review.joinCode && review.usage.hands === 1 && review.usage.openRooms === 2);
  assert(review.usage.sampledObjectUsd > 0);
  assert(review.usage.rooms.some(r => r.inputs > 0 && r.saves > 0));
  assert(
    (await staff(route, admin, { action: 'suspend', reason: 'Test suspension' })).synchronized
  );
  await request(table, a, null, 404);
  await request(route, b, null, 404);
  for (const u of [a, b, c]) assert.equal((await wallet(u)).pending, 0);
  await staff(route, admin, { action: 'restore', reason: 'Test completed' });
  assert.equal((await request(tour, b)).status, 'cancelled');
  await request(table + '/close', c, {}, 403);
  await request(table + '/close', b, {});
  await request(table, b, null, 404);
  const small = await request('tournaments', a, {
    name,
    clubId: id,
    maxPlayers: 2,
    buyIn: 20,
    bigBlind: 20,
    handsPerLevel: 1,
  });
  const run = 'tournaments/' + small.id;
  for (const u of [a, b]) await request(run + '/register', u, {});
  for (let i = 0; i < 30; i++) {
    const state = await request('tables/' + small.id, b);
    if (state.tournament.status === 'completed') break;
    if (state.activePlayerId)
      await request('tables/' + small.id + '/action', state.activePlayerId === a.id ? a : b, {
        action: 'all_in',
      });
    else await sleep(500);
  }
  const leaders = (await lobby(a)).leaderboard;
  assert.equal(
    (await request('players/me/statistics?gameType=tournament', a)).statistics[0].handsPlayed,
    0
  );
  assert.equal(
    leaders.reduce((n, r) => n + r.tournamentsWon, 0),
    1
  );
  assert.equal(
    leaders.reduce((n, r) => n + r.tournamentPrizes, 0),
    40
  );
  assert.equal(
    leaders.reduce((n, r) => n + r.tournamentNet, 0),
    0
  );
  for (const u of [a, b]) assert.equal((await wallet(u)).pending, 0);
  await op('transfer', a, player(b));
  await op('archive', a, {}, 403);
  await op('leave', a);
  await op('announce',b,{message:'Closing for the season'});
  assert(await has(c,'club_announcement'));
  await op('archive', b);
  for(const u of [a,b,c]){
    const inbox=await request('notifications',u);
    assert(!inbox.items.some(i=>i.ref===id&&i.kind.startsWith('club_')));
  }
  console.log('PASS club update and unban notices, archived club inbox cleanup');
  await request(route, c, null, 404);
  assert((await staff(route, admin)).history.some(h => h.action === 'transfer'));
  // Use an isolated owner. No other player receives the test room notices.
  const owned = [];
  for (let i = 0; i < 10; i++)
    owned.push((await request('clubs', outsider, { name: name + ' ' + i })).id);
  assert.equal((await request('clubs', outsider, { name }, 409)).code, 'CLUB_OWNERSHIP_LIMIT');
  const hosted = { ...config, clubId: owned[0] };
  const rooms = [];
  for (let i = 0; i < 20; i++) rooms.push((await request('tables', outsider, hosted)).tableId);
  assert.equal((await request('tables', outsider, hosted, 409)).code, 'CLUB_GAME_LIMIT');
  assert.equal(
    (await request('tournaments', outsider, { name, clubId: owned[0], buyIn: 100 }, 409)).code,
    'CLUB_GAME_LIMIT'
  );
  const league = (suffix, body = {}) => request('clubs/' + owned[0] + '/' + suffix, outsider, body);
  const template = await league('templates', { name: 'Monthly', buyIn: 30 });
  const start = Date.now() + 3600000;
  const season = await league('seasons', {
    league: 'Monthly club',
    name: 'Spring',
    templateId: template.id,
    schedule: {
      frequency: 'monthly',
      timeZone: 'UTC',
      firstLocal: new Date(start).toISOString().slice(0, 19),
      endsOn: new Date(start + 75 * 86400000).toISOString().slice(0, 10),
    },
  });
  assert.equal(season.events.length, 3);
  assert.equal(season.events[0].status, 'retrying');
  const usage = (await staff('clubs/' + owned[0], admin)).usage.seasons[0];
  assert.equal(usage.failures, 1);
  assert.equal(usage.events[0].error, 'CLUB_GAME_LIMIT');
  for (const room of rooms)
    assert.equal((await request('tables/' + room + '/close', outsider, {})).closed, true);
  const retried = await league('seasons/' + season.id + '/sync');
  assert.equal(retried.events[0].tournamentId, season.events[0].eventId);
  await request('tournaments/' + season.events[0].eventId + '/cancel', outsider, {});
  await league('seasons/' + season.id + '/finalize');
  console.log('PASS monthly schedule, full-club failure telemetry and recovery with original ID');
  for (const key of owned) await request('clubs/' + key + '/archive', outsider, {});
  console.log(
    'PASS ownership and open-room caps for cash and tournaments, all test clubs archived'
  );
  console.log(
    'PASS private tournaments, club usage, suspension refunds, restoration, final prizes, transfer and archive'
  );
};
