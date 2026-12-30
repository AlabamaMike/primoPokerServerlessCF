const assert = require('node:assert/strict');
const WebSocket = require('ws');
const sleep = n => new Promise(r => setTimeout(r, n));

module.exports = async function inboxTests({ host, agent, api }) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(
      new URL(host).hostname
    )
  );
  const sockets = [];
  async function register() {
    const username = 'inbox' + crypto.randomUUID().slice(0, 10),
      password = crypto.randomUUID() + 'Aa1!';
    const r = await api('auth/register', null, {
      username,
      password,
      email: username + '@example.invalid',
    });
    return { id: r.user.id, token: r.tokens.accessToken, username, password };
  }
  const page = u => api('notifications', u.token);
  function open(u, browser = false) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        host.replace(/^http/, 'ws') + '/api/notifications/socket' + (browser ? '?browser=1' : ''),
        u ? ['primo.notifications.v1', u.token] : [],
        { agent, handshakeTimeout: 12000 }
      );
      sockets.push(ws);
      ws.frames = [];
      ws.on('message', d => ws.frames.push(JSON.parse(d)));
      ws.once('open', () => resolve(ws));
      ws.on('error', () => reject(Error('Notification socket failed to open')));
      ws.on('close', code => (ws.finalCode = code));
    });
  }
  async function until(fn, label) {
    for (let n = 0; n < 100; n++) {
      const x = await fn();
      if (x) return x;
      await sleep(80);
    }
    throw Error('Notification timeout for ' + label);
  }
  const frame = (ws, match, label) => until(() => ws.frames.find(match), label);
  const sync = (ws, kind) =>
    frame(
      ws,
      m => m.type === 'notification_sync' && (!kind || m.items.some(x => x.kind === kind)),
      kind || 'initial sync'
    );
  const request = (from, to) => api('friends/request', from.token, { receiverId: to.id }, 201);
  try {
    await api('notifications', null, null, 401);
    await api('notifications', null, null, 204, 'OPTIONS');
    const [a, b, c, d, e, f] = await Promise.all(Array.from({ length: 6 }, register));
    const login = await api('auth/login', null, { username: b.username, password: b.password });
    const other = { token: login.tokens.accessToken };
    await assert.rejects(open({ token: 'bad' }));
    const refusal = async (u, code) => {
      const rejected = await open(u, true);
      const error = await frame(rejected, m => m.type === 'error', code);
      assert.equal(error.payload.code, code);
      assert(!rejected.frames.some(m => m.type === 'notification_sync'));
    };
    await refusal(null, 'INVALID_PROTOCOL');
    await refusal({ token: 'bad' }, 'AUTH_REQUIRED');
    const one = await open(b),
      two = await open(other);
    await Promise.all([sync(one), sync(two)]);
    const first = await request(a, b);
    const entry = (await sync(one, 'friend_request')).items[0];
    await sync(two, 'friend_request');
    assert(entry.actorId === a.id && entry.ref === String(first.id));
    assert.equal((await api('notifications/read', c.token, { ids: [entry.id] })).changed, 0);
    assert.equal((await api('notifications/read', other.token, { ids: [entry.id] })).changed, 1);
    await frame(one, m => m.items?.some(i => i.id === entry.id && i.readAt), 'read receipt');
    assert.equal((await api('notifications/read', b.token, { ids: [entry.id] })).changed, 0);
    await api('friends/' + first.id + '/reject', b.token, {});
    const aa = await open(a);
    assert.equal((await sync(aa, 'friend_rejected')).unread, 1);
    const next = await request(a, b);
    await api('friends/' + next.id + '/accept', b.token, {});
    await sync(aa, 'friend_accepted');
    const slice = await api('notifications?limit=1', a.token);
    assert(slice.nextBefore && slice.unread === 2);
    assert(
      (await api('notifications?limit=1&before=' + slice.nextBefore, a.token)).items[0].id <
        slice.nextBefore
    );
    assert.equal(
      (await api('notifications/read', a.token, { through: slice.nextBefore })).changed,
      2
    );
    console.log(
      'PASS lobby socket authentication, two sessions, live friend changes, offline catch-up, pagination, private read receipts'
    );
    one.close();
    await until(() => one.finalCode, 'tab close');
    assert.equal((await api('friends', a.token)).friends[0].isOnline, true);
    two.close();
    await frame(
      aa,
      m => m.type === 'friend_presence' && !m.online && m.playerId === b.id,
      'last tab offline'
    );
    const back = await open(b);
    await frame(
      aa,
      m => m.type === 'friend_presence' && m.online && m.playerId === b.id,
      'first tab online'
    );
    await sync(back);
    const table = await api('tables', a.token, {
      name: 'Inbox rehearsal',
      gameType: 'texas_holdem',
      bettingStructure: 'no_limit',
      gameFormat: 'cash',
      maxPlayers: 2,
      minBuyIn: 20,
      maxBuyIn: 200,
      smallBlind: 1,
      bigBlind: 2,
    });
    const tableId = table.tableId,
      invite = { tableId, playerId: b.id };
    assert.equal(
      (await api('notifications/invite', c.token, invite, 409)).code,
      'INVITE_UNAVAILABLE'
    );
    assert.equal((await api('notifications/invite', b.token, invite, 409)).code, 'SELF_INVITE');
    await api('notifications/invite', a.token, { ...invite, tableId: crypto.randomUUID() }, 404);
    await api('notifications/invite', a.token, invite);
    assert.equal(
      (await api('notifications/invite', a.token, invite, 409)).code,
      'DUPLICATE_INVITE'
    );
    const secondTable = await api('tables', a.token, table.config);
    const cooldown = await api(
      'notifications/invite',
      a.token,
      { ...invite, tableId: secondTable.tableId },
      409
    );
    assert.equal(cooldown.code, 'INVITE_COOLDOWN');
    assert(cooldown.retryAfter > 0);
    assert.equal((await sync(back, 'table_invite')).items[0].ref, tableId);
    for (const u of [a, b]) await api('tables/' + tableId + '/join', u.token, { buyIn: 100 });
    assert.equal(
      (await api('notifications/watch', c.token, { tableId, enabled: true })).watching,
      true
    );
    const watches = async u => (await api('notifications/watch', u.token)).watches;
    assert((await watches(c)).some(w => w.tableId === tableId && w.expiresAt > Date.now()));
    assert.deepEqual(await watches(d), []);
    for (const u of [a, b]) await api('tables/' + tableId + '/leave', u.token, {});
    await until(
      async () => (await page(c)).items.some(x => x.kind === 'seat_available' && x.ref === tableId),
      'available seat'
    );
    assert.deepEqual(await watches(c), []);
    await api('blocks', b.token, { blockedId: a.id });
    assert(!(await page(b)).items.some(x => x.actorId === a.id));
    await api('notifications/invite', a.token, invite, 409);
    console.log(
      'PASS presence across tabs, friend-only public invites, duplicates, blocking and seat alerts'
    );
    const prefs = await api('notifications/preferences', b.token);
    const visible = await request(f, b);
    await frame(back, m => m.items?.some(i => i.actorId === f.id), 'visible request');
    const peer = await open(other);
    await sync(peer);
    await api('notifications/preferences', b.token, { ...prefs, quietUntil: Date.now() + 60000 });
    await Promise.all(
      [peer, back].map(ws =>
        frame(ws, m => m.type === 'preferences_changed' && m.silent, 'preference propagation')
      )
    );
    await api('friends/' + visible.id, f.token, null, 200, 'DELETE');
    await Promise.all(
      [peer, back].map(ws =>
        frame(
          ws,
          m => m.type === 'friendship_changed' && m.ref === String(visible.id) && m.silent,
          'quiet withdrawal'
        )
      )
    );
    const quiet = await request(d, b);
    await sleep(250);
    assert(!back.frames.some(m => m.items?.some(i => i.actorId === d.id)));
    assert((await page(b)).items.some(i => i.actorId === d.id));
    const untilTime = Date.now() + 2000;
    await api('notifications/preferences', b.token, { ...prefs, quietUntil: untilTime });
    await Promise.all(
      [peer, back].map(ws =>
        frame(ws, m => m.items?.some(i => i.actorId === d.id), 'automatic quiet catch-up')
      )
    );
    assert(Date.now() >= untilTime - 250);
    console.log('PASS silent changes during quiet hours and automatic catch-up on two sessions');
    await api('notifications/preferences', b.token, {
      ...prefs,
      inApp: { ...prefs.inApp, social: false },
    });
    await request(e, b);
    assert(!(await page(b)).items.some(i => i.actorId === e.id));
    await api('friends/' + quiet.id, d.token, null, 200, 'DELETE');
    assert(!(await page(b)).items.some(i => i.actorId === d.id));
    await api('auth/logout', b.token, {});
    await frame(back,m=>m.payload?.code==='SESSION_REVOKED','logout delivery without client sync');
    for(let i=0;i<360 && !back.finalCode;i++)await sleep(100);
    assert.equal(back.finalCode,4003);
    assert(back.frames.some(m => m.payload?.code === 'SESSION_REVOKED'));
    console.log(
      'PASS quiet mode, disabled categories, request withdrawal and revoked session eviction'
    );
    const group = await Promise.all(
      [c, d, e, f].flatMap(u => Array.from({ length: 6 }, () => open(u)))
    );
    await Promise.all(group.map(ws => sync(ws)));
    for (const ws of group) {
      ws.frames = [];
      ws.send('sync');
    }
    await Promise.all(group.map(ws => sync(ws)));
    await request(c, f);
    await Promise.all(group.slice(-6).map(ws => sync(ws, 'friend_request')));
    assert(
      !group.slice(0, -6).some(ws => ws.frames.some(m => m.items?.some(i => i.actorId === c.id)))
    );
    console.log(
      'PASS 24 simultaneous notification sockets, concurrent sync and six-device isolated fanout'
    );
    await Promise.all([open(c), open(c)]);
    await refusal(c, 'CONNECTION_LIMIT');
    console.log('PASS browser notification refusals and one-shot watch isolation');
  } finally {
    for (const ws of sockets) if (ws.readyState === 1) ws.close();
  }
};
