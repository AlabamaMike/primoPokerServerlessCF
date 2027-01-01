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
// Print only aggregate client timings, never tokens, IDs or request bodies.
const timings = [];
if (process.argv.includes('--profile'))
  process.on('exit', () => {
    const ms = timings.sort((a, b) => a - b);
    console.log(
      'Client latency (ms)',
      JSON.stringify({
        calls: ms.length,
        median: ms[Math.floor(ms.length * 0.5)],
        p95: ms[Math.floor(ms.length * 0.95)],
      })
    );
  });
async function api(route, token, body, status = 200, method = body ? 'POST' : 'GET') {
  const started = Date.now();
  const target = new URL(host + '/api/' + route);
  const res = await new Promise((ok, fail) => {
    const req = require(target.protocol.slice(0, -1)).request(
      target,
      {
        agent: agent || false,
        method,
        headers: {
          Origin: 'https://frontend.example',
          ...(method === 'OPTIONS'
            ? {
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
              }
            : {}),
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      r => {
        let b = '';
        r.on('data', c => (b += c));
        r.on('end', () => ok([r.statusCode, b, r.headers]));
      }
    );
    req.setTimeout(14000, () => req.destroy(new Error('timeout')));
    req.on('error', fail);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  timings.push(Date.now()-started);
  if (!route.startsWith('auth/'))
    assert.equal(
      res[2]['access-control-allow-origin'],
      '*',
      route + ' ' + method + ' ' + res[0] + ' CORS'
    );
  if (method === 'OPTIONS') {
    for (const field of ['authorization', 'content-type', 'idempotency-key'])
      assert(res[2]['access-control-allow-headers'].toLowerCase().includes(field));
    assert(res[2]['access-control-allow-methods'].includes('POST'));
  }
  if (status === 429) assert(Number(res[2]['retry-after']) > 0, 'Retry-After required');
  if (status === 204 && res[0] === status) return;
  let out;
  try {
    out = JSON.parse(res[1]);
  } catch {
    throw Error(route + ' status ' + res[0] + ' non-json ' + res[1].slice(0, 75));
  }
  if (route === 'openapi.json' && res[0] === 200) return out;
  if (res[0] !== status || (status < 300 && !out.success))
    throw Error(route + ' returned ' + res[0] + ' ' + JSON.stringify(out.error)?.slice(0, 155));
  if (route === 'profiles/me' && method === 'GET' && status === 200)
    assert(!('displayName' in out));
  return status >= 400 ? out.error : out.data;
}
async function user() {
  const username = 'test' + crypto.randomUUID().slice(0, 8),
    password = crypto.randomUUID() + '!xA1',
    email = username + '@example.invalid';
  const reg = await api('auth/register', null, { username, email, password });
  const invalid = await api('auth/login', null, { username, password: password + 'other' }, 401);
  assert.deepEqual(await api('auth/login', null, { username: 'x' + username, password }, 401), invalid);
  for (const bad of ['z2', 'two words', username.toUpperCase()]) {
    await api('auth/register', null, {username: bad, email: 'alt' + email, password},
      bad === username.toUpperCase() ? 409 : 400);
  }
  const u = await api('auth/login', null, { username, password });
  await api('players/me', u.tokens.refreshToken, null, 401);
  const refreshed = await api('auth/refresh', null, { refreshToken: u.tokens.refreshToken });
  const token = refreshed.accessToken;
  const me = await api('players/me', token);
  assert.equal(me.id, reg.user.id);
  assert.ok(Date.parse(me.createdAt));
  assert.equal(me.createdAt, reg.user.createdAt);
  await api('players/me', token, {email:'garbage'}, 400, 'PUT');
  await api('players/me', token, {username:'invalid name'}, 400, 'PUT');
  assert.equal((await api('players/me', token)).email, email);
  console.log('PASS register, reject bad password, login, refresh, profile');
  assert.equal(me.chipCount, 10000);
  return { token, username, id: me.id, refresh: u.tokens.refreshToken };
}

async function social(a, b) {
  const put = (data, status) => api('profiles/me', b.token, data, status, 'PUT');
  const name = 'Name ' + b.id.slice(0, 8);
  const search = () => api('profiles?search=' + name.toLowerCase(), a.token);
  const publicPath = 'profiles/' + b.id;
  await api('profiles/me', null, null, 401);
  await api('friends', null, null, 401);
  await api('friends/requests', null, null, 401);
  const fresh = await api('profiles/me', b.token);
  assert.equal(fresh.playerId, b.id);
  assert.equal(fresh.isPublic, false);
  assert((await put({ displayName: 'x' }, 400)).fields.displayName);
  const stats = () => api('players/' + b.id + '/statistics', a.token);
  assert.equal((await api('players/me/statistics', b.token)).statistics[0].handsPlayed, 0);
  await api('players/' + b.id + '/statistics', a.token, null, 403);
  await put({ countryCode: 'bad' }, 400);
  assert((await put({countryCode:'ZZ'},400)).fields.countryCode);
  const created = await put({ playerId: a.id, displayName: name, bio: 'hello', countryCode: 'US' });
  assert.equal(created.playerId, b.id);
  assert.equal(created.isPublic, false);
  await api(publicPath, a.token, null, 404);
  assert.deepEqual(await search(), []);
  await put({ isPublic: true });
  assert.equal((await stats()).statistics[0].handsPlayed, 0);
  const found = (await search())[0];
  assert.equal(found.playerId, b.id);
  assert.equal(found.bio, 'hello');
  assert(!('email' in found) && !('_version' in found));
  assert.equal((await api(publicPath)).countryCode, 'US');
  for (const clear of [null,'']) {
    await put({avatarUrl:'https://example.invalid/a.png',countryCode:'CA'});
    await put({avatarUrl:clear});
    assert.equal((await api(publicPath)).countryCode,'CA');
    await put({countryCode:clear});
    for(const profile of [await api(publicPath),await api('profiles/me',b.token)]) {
      assert.equal(profile.avatarUrl,undefined);
      assert.equal(profile.countryCode,undefined);
      assert.equal(profile.displayName,name);
    }
  }
  console.log('PASS ISO country validation and clearing avatar and country independently');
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
  assert.equal((await send(a,crypto.randomUUID(),404)).code,'PLAYER_NOT_FOUND')
  assert.equal((await send(a,'broken',400)).field,'receiverId')
  await api('friends/request', a.token, {}, 400);
  const first = await send(a, found.playerId);
  assert.equal((await send(a,b.id,409)).code,'FRIENDSHIP_CONFLICT');
  await send(b, a.id, 409);
  assert.deepEqual(await requests(a), []);
  for (const path of ['requests/sent', 'outgoing', 'sent'])
    assert.equal((await api('friends/' + path, a.token)).requests[0].userId, b.id);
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
  assert.equal((await friends(a))[0].displayName,name)
  await put({isPublic:false})
  assert.equal((await friends(a))[0].displayName,b.username)
  await put({isPublic:true})
  assert.equal((await friends(b))[0].userId, a.id);
  assert.deepEqual(await requests(b), []);
  await api('friends/' + a.id, b.token, null, 200, 'DELETE');
  assert.deepEqual(await friends(a), []);
  assert.deepEqual(await friends(b), []);
  console.log(
    'PASS friend requests, validation, duplicate and crossed requests, reject, retry, accept, remove'
  );

  const withdrawn = await send(a, b.id);
  await api('friends/' + withdrawn.id, b.token, null, 404, 'DELETE');
  assert.equal((await api('friends/' + withdrawn.id, a.token, null, 200, 'DELETE')).outcome,'withdrawn');
  assert.deepEqual((await api('friends/requests/sent', a.token)).requests, []);
  assert.deepEqual(await requests(b), []);
  const third = await send(a, b.id);
  await decide(b, third.id, 'decline');
  const fourth = await send(a, b.id);
  await decide(b, fourth.id, 'accept');
  await api('friends/' + crypto.randomUUID(), a.token, null, 404, 'DELETE');
  await api('friends/' + fourth.id, a.token, null, 200, 'DELETE');
  assert.deepEqual(await friends(b), []);
  await api('friends/' + fourth.id, a.token, null, 404, 'DELETE');
  const lookup = async () => (await api('players/search?q=' + b.username, a.token)).players;
  assert.equal((await lookup())[0].playerId, b.id);
  const byName = () => api('players/search?q=' + encodeURIComponent(name), a.token);
  assert.equal((await byName()).players[0].displayName,name);
  await api('players/search?q=t', a.token);
  await api('notes', null, null, 401);
  assert.equal((await api('notes',a.token,{},400)).code,'INVALID_NOTE')
  assert.equal((await api('blocks/'+b.id,a.token,null,404,'DELETE')).code,'BLOCK_NOT_FOUND')
  assert.equal((await api('blocks',a.token,{blockedId:a.id},400)).code,'INVALID_PLAYER')
  const tooLong=await api('notes', a.token, {subjectId:b.id,note:'n'.repeat(1001)},400);
  assert.equal(tooLong.limit,1000);assert.equal(tooLong.field,'note');
  await api('notes', a.token, { subjectId: b.id, note: 'private text' }, 201);
  assert.equal((await api('notes', a.token)).notes[0].note, 'private text');
  assert.deepEqual((await api('notes', b.token)).notes, []);
  assert.equal((await api('notes/' + b.id, b.token, null, 404)).code,'NOTE_NOT_FOUND');
  await api('notes/' + b.id, a.token, {note:'n'.repeat(1000)},200,'PUT');
  await api('notes/' + b.id, a.token, { note: 'changed' }, 200, 'PUT');
  assert.equal((await api('notes/search?q=changed', a.token)).notes[0].subjectId, b.id);
  await api('notes/' + b.id, a.token, null, 200, 'DELETE');
  assert.deepEqual((await api('notes', a.token)).notes, []);
  await send(a, b.id);
  await api('blocks', b.token, { blockedId: a.id });
  assert.equal((await api('blocks', b.token)).blocks[0].blockedId, a.id);
  assert.deepEqual(await requests(b), []);
  assert.deepEqual(await lookup(), []);
  await send(a, b.id, 403);
  assert.deepEqual((await byName()).players, []);
  for (const path of ['blocks/'+a.id, 'friends/block/'+a.id, 'players/'+a.id+'/block']) {
    await api(path, b.token, null, 200, 'DELETE');
    assert.deepEqual((await api('blocks', b.token)).blocks, []);
    if (!path.startsWith('players')) await api('blocks', b.token, { blockedId: a.id });
  }
  const last = await send(a, b.id);
  await decide(b, last.id, 'accept');
  console.log(
    'PASS outgoing, decline, relationship ID removal, private notes, search and blocking'
  );
  await put({ isPublic: false });
  assert.deepEqual((await byName()).players, []);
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
  assert.equal(row.bettingStructure,table.config.bettingStructure);
  assert.equal(row.maxPlayers, 2);
  assert.equal(row.minBuyIn, 20);
  assert(!listings.some(t => t.id === hidden.tableId));
  assert.equal((await api('tables?tableId=' + id))[0].id, id);
  await api('tables/' + crypto.randomUUID(), b.token, null, 404);
  const protectedTable = await api('tables/' + hidden.tableId);
  assert.equal(protectedTable.config.requiresPassword, true);
  assert.equal(hidden.config.requiresPassword, true);
  assert.equal((await api('tables/' + id)).config.requiresPassword, false);
  assert(!JSON.stringify([hidden, protectedTable]).includes(secret));
  assert.equal(
    (await api('tables/' + hidden.tableId + '/join', b.token, { buyIn: 100 }, 403)).message,
    'Invalid table password'
  );
  await api('tables/' + hidden.tableId + '/join', b.token, { buyIn: 100, password: secret });
  await api('tables/' + hidden.tableId + '/leave', b.token, {});
  const lobby = await api('lobby/tables?stakes=low&seats_available=2-2&game_type=texas_holdem');
  assert(lobby.tables.some(t => t.id === id && t.seats.available === 2));
  assert(!lobby.tables.some(t => t.id === hidden.tableId));
  assert(!(await api('lobby/tables?stakes=high')).tables.some(t => t.id === id));
  for(const query of ['limit=0','limit=101','seats_available=x','sort=nope','game_type=zzz','stakes=zzz']){
    const error=await api('lobby/tables?'+query,b.token,null,400)
    assert.equal(error.code,'INVALID_LOBBY_QUERY')
    assert.equal(error.field,query.split('=')[0])
  }
  await api('tables', a.token, { ...table.config, name: 'Pagination QA' });
  const page = await api('lobby/tables?limit=1');
  assert.equal(page.tables.length, 1);
  assert(page.pagination.hasMore);
  const next = await api('lobby/tables?limit=1&cursor=' + page.pagination.cursor);
  assert.notEqual(page.tables[0].id, next.tables[0].id);
  for (const key of ['page=2', 'offset=1'])
    assert.equal((await api('lobby/tables?limit=1&' + key)).tables[0].id, next.tables[0].id);
  const lookup = async extra =>
    (await api('lobby/tables?search=' + encodeURIComponent(table.config.name) + extra)).tables;
  assert.equal((await lookup('&gameType=texas_holdem&minStakes=2&hasSeats=true'))[0].id, id);
  for (const extra of ['&gameType=omaha', '&minStakes=3', '&hasSeats=false'])
    assert.equal((await lookup(extra)).length, 0);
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
  const hour=new Date().getUTCHours()
  const review=hour>=2 && hour<6
  const withdrawal=await api('wallet/withdraw', t, { method: 'bank', amount: 40 },review?400:200)
  if(review){
    assert.equal(withdrawal.message,'Transaction requires review')
    await balance(10040)
    const recipient=await extraUser()
    await api('wallet/transfer',t,{toPlayerId:recipient.id,amount:40})
    assert.equal((await api('wallet/balance',recipient.token)).balance,10040)
  }
  await balance(10000);
  await api('wallet/buyin', t, { amount: 100, tableId });
  await balance(9900, 100);
  await api('wallet/cashout', t, { tableId, chipAmount: 100 });
  await balance(10000);
  const history = await api('wallet/transactions', t);
  assert(history.transactions.length >= 5);
  console.log('PASS wallet, rejected invalid deposit, hold/release, history and '+(review?'overnight withdrawal review':'withdrawal'));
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
async function policyCloses(table, busy) {
  const {token}=await extraUser();
  const tabs=Array.from({length:4},()=>({token}));
  const closed=socket=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Missing policy close')),15000);
    socket.once('close',code=>{clearTimeout(timer);resolve(code)});
  });
  try{
    await Promise.all(tabs.map(tab=>connect(tab,table)));
    const url=host.replace(/^http/,'ws')+'/?tableId='+table+'&token='+token;
    await new Promise((resolve,reject)=>{
      const fifth=new WebSocket(url,{agent,handshakeTimeout:9000});
      fifth.once('unexpected-response',(req,res)=>{
        // A custom ws rejection handler owns the failed upgrade. Closing it
        // here avoids waiting on the edge keep-alive after the last test.
        res.destroy();
        req.destroy();
        if(res.statusCode===429 && Number(res.headers['retry-after'])>0)resolve();
        else reject(Error('Unexpected connection cap response'));
      });
      fifth.once('open',()=>{fifth.close();reject(Error('Connection cap was exceeded'))});
      fifth.on('error',reject);
    });
    if(!busy){
      const invalid=new WebSocket(url+'&browser=1&table=9',{agent,handshakeTimeout:9000})
      const refused=closed(invalid)
      const errors=[]
      invalid.on('error',()=>{})
      invalid.on('message',raw=>errors.push(JSON.parse(raw)))
      assert.equal(await refused,4000)
      assert.equal(errors[0]?.payload.code,'INVALID_TABLE_NUMBER')
      assert.equal(errors.length,1)
    }
    const fifth=new WebSocket(url+'&browser=1',{agent,handshakeTimeout:9000});
    const cap=closed(fifth);
    const frames=[];
    fifth.on('error',()=>{});
    fifth.on('message',raw=>frames.push(JSON.parse(raw)));
    assert.equal(await cap,4008);
    assert.equal(frames[0]?.payload.code,'CONNECTION_LIMIT');
    assert(!frames.some(f=>f.type==='table_state_update'||f.type==='hole_cards'));
    for(const [index,code] of [1009,1008].entries()){
      const tab=tabs[index];
      const done=closed(tab.socket), start=Date.now();
      if(code===1009)tab.socket.send('é'.repeat(4097));
      else for(let i=0;i<11;i++) tab.socket.send(JSON.stringify({type:'request_state_sync',payload:{compact:true}}));
      assert.equal(await done,code);
      const elapsed=Date.now()-start;
      const policy=tab.messages.find(x=>x.type==='policy_close')?.payload;
      if(process.argv[2]==='stage')assert.equal(policy?.code,code);
      console.log('PASS socket close',JSON.stringify({busy,code,elapsed,serverMs:policy && policy.closingAt-policy.receivedAt}));
    }
  }finally{for(const tab of tabs)tab.socket?.terminate()}
}
async function play(players, table) {
  const route = 'tables/' + table;
  const state = () => api(route);
  for (const u of players) await api(route + '/join', u.token, { buyIn: 100 });
  const full = (await api('lobby/tables?seats_available=0-0')).tables.find(t => t.id === table);
  assert(full.isActive && full.seats.occupied === 2);
  let s = await state();
  const commitment=s.gameState.dealCommitment;
  assert.match(commitment,/^[a-f0-9]{64}$/);
  assert.equal(s.phase, 'pre_flop');
  assert.equal(s.pot, 3);
  assert.deepEqual(s.gameState.sidePots, []);
  const other = players.find(u => u.id !== s.activePlayerId);
  try {
    const viewer = await extraUser();
    await connect(viewer, table);
    try {
      viewer.socket.send(JSON.stringify({type:'request_state_sync'}));
      const sync = await wait(viewer, 'state_sync_response');
      assert(sync.isSpectator && !sync.isPlayer);
      assert.equal(sync.tableState.spectatorCount,1);
      assert(!viewer.messages.some(m => m.type === 'hole_cards'));
      assert(!JSON.stringify(sync).includes('holeCards'));
      viewer.messages=[];
      viewer.socket.send(JSON.stringify({type:'request_state_sync',payload:{compact:true,knownVersion:sync.currentVersion}}));
      const compact=await wait(viewer,'state_sync_response');
      assert.equal(compact.syncResult.type,'unchanged');
      assert(!compact.tableState);
      viewer.messages=[];
      viewer.socket.send(JSON.stringify({type:'player_action',payload:{action:'fold',expectedVersion:-1}}));
      assert.equal((await wait(viewer,'error')).code,'RESYNC_REQUIRED');
      console.log('PASS compact sync and stale action rejection');
      console.log('PASS public spectator sync without private cards');
    } finally { viewer.socket.close(); }
    await policyCloses(table,true);
    for (const u of players) await connect(u, table);
    const tab = {token: players[1].token};
    await connect(tab, table);
    await wait(tab, 'hole_cards');
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Missing peer close acknowledgement')), 10000);
      tab.socket.once('close', (code, reason) => {
        clearTimeout(timer);
        resolve([code, reason.toString()]);
      });
      tab.socket.close(4101, 'client reset');
    });
    assert.deepEqual(reply, [4101, 'client reset']);
    console.log('PASS table preserves the peer close code and reason');
    players[1].socket.send(JSON.stringify({type:'request_state_sync'}));
    assert((await wait(players[1], 'state_sync_response')).isPlayer);
    assert((await state()).players.every(p => p.status !== 'disconnected'));
    console.log('PASS simultaneous sockets and close in second tab');
    assert.equal((await api('friends', players[0].token)).friends[0].isOnline, true);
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
      assert.equal(result.dealCommitment,commitment);
      const replay=await api('games/'+result.gameId+'/replay',u.token);
      assert.equal((await (await import('./verify-hand.mjs')).verifyHand(replay,commitment)).status,'verified');
      assert.deepEqual(
        result.showdown,
        players.map((p, i) => ({ playerId: p.id, cards: cards[i].cards }))
      );
      u.messages = [];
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
    for (const u of players) assert.deepEqual((await wait(u, 'hand_complete')).showdown, []);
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
  const returns = [...g.winners, ...g.refunds];
  assert.equal(
    returns.reduce((n, w) => n + w.amount, 0),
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
      10000 -
        stakes[i] +
        returns.filter(w => w.playerId === u.id).reduce((n, w) => n + w.amount, 0),
      0,
    ])
  );
  console.log(
    'PASS nine seats, duplicate and unfunded joins, late joiners, deferred all-in exit, layered awards and exact wallet conservation'
  );

  for (const action of ['call', 'raise']) {
    const [short, big, late] = fresh.slice(5, 8);
    const snapshot=async u=>(await api('players/me/statistics/advanced',u.token)).summary;
    const before=await snapshot(short),waiting=await snapshot(late);
    const shortId = await create({ maxPlayers: 3, maxBuyIn: 500 });
    const path = 'tables/' + shortId;
    const move = (u, action, amount) => api(path + '/action', u.token, { action, amount });
    await api(path + '/join', short.token, { buyIn: 92 });
    await api(path + '/join', big.token, { buyIn: 312 });
    await move(short, 'call');
    await api(path + '/join', late.token, { buyIn: 100 });
    await move(big, 'check');
    const flop = await api(path);
    assert.equal(flop.phase, 'flop');
    assert.equal(flop.activePlayerId, big.id);
    assert(flop.players.find(p => p.id === late.id).waiting);
    await api(path + '/action', late.token, { action: 'fold' }, 400);
    await move(big, 'bet', 310);
    const facing = await api(path);
    assert.equal(facing.activePlayerId, short.id);
    assert.equal(facing.gameState.currentBet, 310);
    assert.deepEqual(facing.gameState.sidePots, []);
    assert.equal(facing.players.find(p => p.id === short.id).chips, 90);
    assert(!JSON.stringify(facing).includes('holeCards'));
    await connect(short, shortId);
    try {
      await wait(short, 'hole_cards');
      short.socket.send(
        JSON.stringify({
          type: 'player_action',
          payload: { action, ...(action === 'raise' ? { amount: 90 } : {}) },
        })
      );
      const ack = await wait(short, 'action_success');
      assert.equal(ack.action, 'call');
      const complete = await wait(short, 'hand_complete');
      assert.deepEqual(complete.refunds, [{ playerId: big.id, amount: 220 }]);
      assert.equal(
        complete.winners.reduce((n, p) => n + p.amount, 0),
        184
      );
      assert.equal(complete.communityCards.length, 5);
      assert.deepEqual(
        complete.showdown.map(p => p.playerId),
        [short.id, big.id]
      );
      assert(complete.showdown.every(p => p.cards.length === 2));
      if (!complete.winners.some(w => w.playerId === short.id)) {
        assert.equal((await wait(short,'player_stood_up')).chipCount, 0);
        short.socket.send(JSON.stringify({type:'request_state_sync'}));
        const sync = await wait(short,'state_sync_response');
        assert(sync.isSpectator && !sync.isPlayer);
        assert(short.messages.slice(short.messages.findIndex(m => m.type === 'hand_complete') + 1)
          .some(m => m.type === 'table_state_update'));
      }
      const final = await api(path);
      assert(!JSON.stringify(final).includes('holeCards') && !final.gameState.showdown);
      assert.equal(final.players.find(p => p.id === late.id).chips, 100);
      await Promise.all(final.players.map(p => api(path + '/leave', find(p.id).token, {})));
      const review='games/'+complete.gameId+'/replay';
      const replay=await api(review,short.token);
      await api(review,late.token,null,404);
      assert.equal((await (await import('./verify-hand.mjs')).verifyHand(replay,complete.dealCommitment)).status,'verified');
      assert.deepEqual(replay.settlement.refunds,complete.refunds);
      assert.equal(replay.settlement.pot,184);
      const call=replay.actions.at(-1);
      assert.equal(call.stackBefore,90);
      assert.equal(call.toCall,310);
      assert.equal(call.callPrice,90/184);
      assert.equal(call.board.length,3);
      const report=await snapshot(short);
      assert.equal(report.calls,before.calls+1);
      assert.equal(report.raises,before.raises);
      assert.equal(report.showdowns,before.showdowns+1);
      assert.equal((await snapshot(late)).handsPlayed,waiting.handsPlayed);
      console.log('PASS short all-in counted as call and waiting player excluded');
    } finally {
      short.socket?.terminate();
    }
  }
  console.log(
    'PASS 90 facing 310 by call and stack-sized raise, 220 returned, 184 awarded, waiting seat excluded'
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
    assert.equal((await snapshot()).gameState.deadline, s.gameState.deadline);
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
  const timerId = await create({ timeBank: 4 });
  const timerPath = 'tables/' + timerId;
  for (const u of [a, b]) await api(timerPath + '/join', u.token, { buyIn: 100 });
  const opening = await api(timerPath);
  assert(opening.gameState.deadline - Date.parse(opening.gameState.timestamp) <= 4100);
  await pause(4600);
  const timedOut = await api(timerPath);
  assert.equal(timedOut.phase, 'finished');
  assert.equal(timedOut.gameState.winners[0].playerId, opening.gameState.bigBlindId);
  for (const u of [a, b]) await api(timerPath + '/leave', u.token, {});
  console.log('PASS action clock auto-folds a silent small blind');
  await Promise.all(fresh.map(u => api('auth/logout', u.token, {})));
}

async function omaha(config) {
  const pair = await Promise.all([extraUser(), extraUser()]);
  const { tableId } = await api('tables', pair[0].token, {
    ...config,
    gameType: 'omaha',
    maxBuyIn: 500,
    bettingStructure: 'pot_limit',
    isPrivate: true,
  });
  const route = 'tables/' + tableId;
  try {
    for (const u of pair) {
      await api(route + '/join', u.token, { buyIn: 500 });
      assert.equal((await api('players/me', u.token)).chipCount, 9500);
      const balance = await api('wallet/balance', u.token);
      assert.deepEqual([balance.balance, balance.pending], [9500, 500]);
      await connect(u, tableId);
    }
    const hands = await Promise.all(pair.map(u => wait(u, 'hole_cards')));
    assert.deepEqual(
      hands.map(h => h.cards.length),
      [4, 4]
    );
    assert.equal(new Set(hands.flatMap(h => h.cards).map(c => JSON.stringify(c))).size, 8);
    const state = await api(route);
    const actor = pair.find(u => u.id === state.activePlayerId);
    await api(route + '/action', actor.token, { action: 'raise', amount: 6 }, 400);
    await api(route + '/action', actor.token, { action: 'fold' });
    for (const u of pair) {
      const expected = u === actor ? 499 : 501;
      await api(route + '/leave', u.token, {});
      assert.equal((await api('wallet/balance', u.token)).balance, 9500 + expected);
      const rows = (await api('wallet/transactions', u.token)).transactions.filter(
        t => t.tableId === tableId
      );
      const entry=rows.find(t=>t.type==='buy_in'),exit=rows.find(t=>t.type==='cash_out');
      assert.deepEqual([entry.balance,entry.totalBalance,entry.frozenAmount],[9500,10000,500]);
      assert.deepEqual([exit.balance,exit.totalBalance,exit.frozenAmount],[9500+expected,9500+expected,0]);
      assert(rows.every(row=>row.tableName===config.name && row.description.includes(config.name)));
      assert.deepEqual(
        rows.map(t => t.amount).sort((a, b) => a - b),
        [-500, expected]
      );
    }
    console.log(
      'PASS Omaha four private cards each, pot limit, 500 buy-in, win/loss, cash-out and ledger'
    );
  } finally {
    for (const u of pair) u.socket?.terminate();
  }
}

async function browserWallet() {
  await Promise.all(
    [
      '',
      '/balance',
      '/transactions',
      '/deposit',
      '/withdraw',
      '/buyin',
      '/cashout',
      '/transfer',
    ].map(s => api('wallet' + s, null, null, 204, 'OPTIONS'))
  );
  await api('wallet', null, null, 401);
  const { token } = await extraUser();
  const post = (amount, status = 200, key) =>
    api('wallet/deposit', token, { amount, method: 'bank', idempotencyKey: key }, status);
  const key = crypto.randomUUID();
  await post(10.5, 400);
  const first = await post(50000, 200, key);
  assert.deepEqual(await post(50000, 200, key), first);
  assert.deepEqual(await post(1, 409, key),{code:'409',message:'Idempotency key already used'});
  const cap=await post(1,400)
  assert.equal(cap.code,'DAILY_DEPOSIT_LIMIT')
  assert.equal(cap.limit,50000)
  assert(cap.resetAt>Date.now() && cap.resetAt%86400000===0)
  assert.equal((await api('players/me', token)).chipCount, 60000);
  assert.equal(
    (await api('wallet/transactions', token)).transactions.filter(
      t => t.type === 'deposit' && t.id === first.transactionId
    ).length,
    1
  );
  for (let i = 0; i < 60; i++) assert.equal((await api('wallet', token)).wallet.balance, 60000);
  await api('wallet', token, null, 429);
  console.log(
    'PASS wallet preflight, whole chips, receipt replay, key conflict, daily cap and 429'
  );
}

async function multiTableEvents() {
  const players = await Promise.all(Array.from({length:5},extraUser));
  const [a,b,c,d,e] = players;
  const wallet = u => api('wallet/balance',u.token);
  const create = (settings={},status=200)=>api('tournaments',a.token,{
    name:'Series '+crypto.randomUUID().slice(0,8),maxPlayers:4,seatsPerTable:3,
    buyIn:101,prizePercentages:[65,35],handsPerLevel:1,...settings
  },status);
  const future = ms => new Date(Date.now()+ms).toISOString();
  for (const invalid of [{prizePercentages:[60,39]},{maxPlayers:13},{minPlayers:5},{startsAt:future(-1000)}])
    await create(invalid,400);
  const queue = 'tournaments/'+(await create({startsAt:future(120000),maxPlayers:2})).id;
  assert((await api(queue)).creatorUsername);
  await api(queue+'/pause',b.token,{},403);
  await api(queue+'/pause',a.token,{});
  assert.equal((await api(queue)).waitlistOpen,false);
  await api(queue+'/register',c.token,{},409);
  await api(queue+'/resume',a.token,{});
  for (const user of [a,b]) await api(queue+'/register',user.token,{});
  await api(queue+'/start',a.token,{},409);
  const full=await api(queue);
  assert.equal(full.registrationOpen,false);
  assert.equal(full.waitlistOpen,true);
  await api(queue+'/waitlist',c.token,{});
  await api(queue+'/waitlist',d.token,{});
  await api(queue+'/waitlist',c.token,{},409);
  assert.equal((await wallet(c)).pending,0);
  await api(queue+'/registrations',null,null,401);
  const waiting = await api(queue+'/registrations',d.token);
  assert.equal(waiting.waitlistOpen,false);
  assert.equal(waiting.waitlistPosition,2);
  assert(!waiting.waitlist && !waiting.waitlistDetails);
  const details=(await api(queue+'/registrations',a.token)).waitlistDetails;
  assert.deepEqual(details.map(w=>w.id),[c.id,d.id]);
  assert(details.every(w=>w.username));
  assert.deepEqual((await api(queue+'/registrations',a.token)).waitlist,[c.id,d.id]);
  await api(queue+'/remove',b.token,{playerId:a.id},403);
  await api(queue+'/remove',a.token,{playerId:b.id});
  assert.equal((await wallet(b)).pending,0);
  assert.equal((await wallet(c)).pending,101);
  await api(queue+'/unregister',d.token,{});
  assert.equal((await api(queue+'/cancel',a.token,{})).status,'cancelled');
  assert.equal((await wallet(c)).pending,0);
  console.log('PASS host permissions, paused registration, full scheduled field, FIFO waitlist and refunds');

  const short = await create({startsAt:future(7000),minPlayers:3});
  await api('tournaments/'+short.id+'/register',e.token,{});
  const event = await create({startsAt:future(12000),minPlayers:4});
  const route = 'tournaments/'+event.id, table = 'tables/'+event.id;
  const field = players.slice(0,4);
  for (const u of field) await api(route+'/register',u.token,{});
  assert.equal((await api(route)).status,'registering');
  await pause(Math.max(0,event.startsAt-Date.now()+500));
  // Query the directory first so a table request cannot substitute for the alarm.
  let live;
  for (let i=0;i<20&&!live;i++) {
    live = (await api('tournaments?status=running')).tournaments.find(t=>t.id===event.id);
    if (!live) await pause(500);
  }
  assert.equal(live?.tables.length,2);
  assert.equal((await api('tournaments/'+short.id)).status,'cancelled');
  assert.equal((await wallet(e)).pending,0);
  console.log('PASS automatic scheduled start via durable alarm and short field cancellation');
  const user = id => field.find(u=>u.id===id);
  const views = await Promise.all([1,2].map(n=>api(table+'?table='+n)));
  assert.equal(new Set(views.flatMap(v=>v.players.map(p=>p.id))).size,4);
  assert.notEqual(views[0].gameState.gameId,views[1].gameState.gameId);
  await api(table+'?table=3',null,null,404);
  const connected = views.map(v=>user(v.activePlayerId));
  try {
    await Promise.all([...field.map(u=>connect(u,event.id)),connect(e,event.id+'&table=2')]);
    assert.equal((await wait(e,'table_state_update')).tableNumber,2);
    e.socket.send(JSON.stringify({type:'spectate_table',payload:{tableNumber:1}}));
    assert.equal((await wait(e,'spectator_joined')).tableState.tableNumber,1);
    e.socket.send(JSON.stringify({type:'spectate_table',payload:{tableNumber:2}}));
    e.socket.send(JSON.stringify({type:'request_state_sync'}));
    assert.equal((await wait(e,'state_sync_response')).tableState.tableNumber,2);
    e.socket.send(JSON.stringify({type:'chat_message',payload:{message:'test'}}));
    assert.equal((await wait(e,'error')).code,'SPECTATOR_CHAT_DISABLED');
    assert(!e.messages.some(m=>m.type==='hole_cards'));
    for (const [i,u] of connected.entries()) {
      const cards = await wait(u,'hole_cards');
      assert.equal(cards.gameId,views[i].gameState.gameId);
      assert.equal(cards.cards.length,2);
      u.socket.send(JSON.stringify({type:'request_state_sync',payload:{}}));
      assert.equal((await wait(u,'state_sync_response')).tableState.tableNumber,i+1);
    }
    await api(table+'/action',connected[1].token,{action:'all_in'});
    assert.equal((await wait(connected[1],'player_action')).tableNumber,2);
    assert(!connected[0].messages.some(m=>m.type==='player_action'));
    assert(!JSON.stringify(views).includes('holeCards'));
    console.log('PASS independent decks, assigned socket sync, private cards and board-scoped actions');
    let finish, sawFinalTable = false;
    for (let i=0;i<100;i++) {
      const current = await api(route);
      if (current.status==='completed') { finish = current; break; }
      // Eliminations are published only after every table has finished.
      // The old assignments remain visible during the inter-round delay.
      // Poll the event until the new seats are published, then route actions.
      const remaining = current.entrants.filter(id=>!current.eliminated.includes(id));
      const expectedTables = Math.ceil(remaining.length/current.seatsPerTable);
      if (current.tables.length > expectedTables) {
        await pause(300);
        continue;
      }
      assert.equal(current.tables.length,expectedTables);
      if (current.tables.length===1 && !sawFinalTable) {
        assert(current.handNumber>1);
        assert.deepEqual([...current.tables[0].playerIds].sort(),remaining.sort());
        await api(table+'?table=2',null,null,404);
        sawFinalTable = true;
      }
      let acted = false;
      for (const board of current.tables) {
        const state = await api(table+'?table='+board.tableNumber);
        if (!state.activePlayerId) continue;
        assert.equal(state.tableNumber,board.tableNumber);
        assert(board.playerIds.includes(state.activePlayerId));
        await api(table+'/action',user(state.activePlayerId).token,{action:'all_in'});
        acted = true;
        break; // A single action can close the round. Refresh assignments.
      }
      if (!acted) await pause(500);
    }
    assert(sawFinalTable && finish && finish.finishes.length===4);
    assert.equal(finish.prizePool,404);
    assert(finish.entrantDetails.every(p=>p.username));
    assert(finish.finishes.every(f=>f.username && f.username===finish.entrantDetails.find(p=>p.id===f.playerId).username));
    const ledger=(await api('wallet/transactions',a.token)).transactions.filter(t=>t.tableId===event.id);
    assert.equal(ledger.length,2);
    assert(ledger.every(t=>t.tournament && t.description.includes(event.name)));
    assert(!e.messages.some(m=>m.type==='hole_cards'));
    assert(e.messages.some(m=>m.type==='table_state_update'&&m.payload.tableNumber===1));
    const move=field.flatMap(u=>u.messages).find(m=>m.type==='tournament_moved')?.payload;
    assert(move && move.eventId===event.id && move.fromTable===2 && move.toTable===1 && move.stateVersion);
    assert.deepEqual(finish.prizes,[263,141]);
    assert.equal(finish.finishes.reduce((sum,p)=>sum+p.prize,0),404);
    for (const u of field) {
      const place = finish.finishes.find(f=>f.playerId===u.id);
      if(place.place>1){
        const eliminated=await wait(u,'tournament_eliminated');
        assert.equal(eliminated.place,place.place);
        assert.equal(eliminated.prize,place.prize);
        assert.equal(eliminated.eventId,event.id);
      }
      const notification=(await api('notifications',u.token)).items.find(i=>i.kind==='tournament_result'&&i.ref===event.id);
      assert.deepEqual(notification?.detail,{place:place.place,prize:place.prize});
      const funds = await wallet(u);
      assert.equal(funds.pending,0);
      assert.equal(funds.balance,9899+place.prize);
      const score = (await api('players/me/statistics?gameType=tournament',u.token)).statistics[0];
      const advanced=await api('players/me/statistics/advanced?format=tournament',u.token);
      assert.equal(advanced.summary.handsPlayed,score.handsPlayed);
      assert.equal(advanced.summary.netChips,score.winnings);
      assert.equal(advanced.positions.reduce((sum,p)=>sum+p.handsPlayed,0),score.handsPlayed);
      assert.equal(score.tournamentPrizes,place.prize);
      assert.equal(score.tournamentsWon,Number(place.place===1));
      const history = (await api('players/me/hands',u.token)).history;
      const first=history.find(h=>h.tableId===event.id && h.round===1 && h.tableNumber);
      assert(first);
      const replay=await api('games/'+first.gameId+'/replay',u.token);
      assert.equal((await (await import('./verify-hand.mjs')).verifyHand(replay,first.dealCommitment)).status,'verified');
      assert.equal(replay.tableNumber,first.tableNumber);
      assert.equal(replay.hero.source,'private');
      assert.equal(replay.round,1);
    }
    console.log('PASS final table consolidation, exact ranked prizes, wallet conservation, histories and wins');
  } finally {
    for (const u of players) u.socket?.terminate();
  }
}

async function shortBlindHistory() {
  const pair=await Promise.all([extraUser(),extraUser()]);
  const {tableId}=await api('tables',pair[0].token,{
    name:'Blind history',gameType:'texas_holdem',bettingStructure:'no_limit',
    gameFormat:'cash',isPrivate:true,maxPlayers:2,minBuyIn:20,maxBuyIn:200,
    smallBlind:25,bigBlind:50,
  });
  const route='tables/'+tableId;
  for (const u of pair) await api(route+'/join',u.token,{buyIn:20});
  const hand=(await api('players/me/hands',pair[1].token)).history[0];
  assert.equal(hand.tableId,tableId);
  assert.deepEqual([hand.smallBlind,hand.bigBlind],[25,50]);
  assert.deepEqual(hand.blindPosts.map(p=>p.amount),[20,20]);
  assert.equal(hand.pot,40);
  for (const u of pair) {
    if ((await api(route)).players.some(p=>p.id===u.id)) await api(route+'/leave',u.token,{});
  }
  console.log('PASS history records actual short blind payments at both seats');
}

async function phaseTwo() {
  const [a,b,viewer] = await Promise.all([extraUser(),extraUser(),extraUser()]);
  const settings = { name: 'SNG ' + crypto.randomUUID().slice(0,8), buyIn: 100, maxPlayers: 2, handsPerLevel: 1 };
  const wallet = u => api('wallet/balance',u.token);
  await api('tournaments', a.token, {...settings, buyIn: 1.5}, 400);
  await api('tournaments', null, settings, 401);
  const first = await api('tournaments', a.token, {...settings,maxPlayers:3});
  const cancel = 'tournaments/' + first.id;
  await api(cancel + '/register', b.token, {});
  await api(cancel + '/register', viewer.token, {});
  assert.equal((await api('tables/' + first.id)).isActive, false);
  assert.equal((await api(cancel)).registered, 2);
  await api(cancel + '/cancel', b.token, {}, 403);
  assert.equal((await api(cancel + '/cancel', a.token, {})).status, 'cancelled');
  assert.equal((await wallet(b)).balance, 10000);
  assert.equal((await wallet(viewer)).balance, 10000);
  await api(cancel + '/register', b.token, {}, 409);
  console.log('PASS tournament validation, host-only cancellation and entry refund');

  const event = await api('tournaments', a.token, settings);
  const route = 'tournaments/' + event.id, table = 'tables/' + event.tableId;
  assert.equal(event.status, 'registering');
  assert((await api('tournaments?status=registering')).tournaments.some(t => t.id === event.id));
  assert(!(await api('tables')).some(t => t.id === event.id));
  await api(table + '/join', b.token, {buyIn:100}, 409);
  await api(route + '/register', a.token, {});
  await api(route + '/register', a.token, {}, 409);
  assert.equal((await wallet(a)).pending,100);
  await api(route + '/unregister', a.token, {});
  assert.equal((await wallet(a)).pending,0);
  await api(route + '/register', a.token, {});
  assert.equal((await api(route + '/register', b.token, {})).status, 'running');
  await api(route + '/register', viewer.token, {}, 409);
  await api(table + '/leave', a.token, {}, 409);
  await api(route + '/cancel', a.token, {}, 409);
  console.log('PASS sit-and-go entry holds, withdrawals, duplicate protection and automatic start');

  const players = [a,b];
  let finished;
  for (let i=0; i<35; i++) {
    const state = await api(table);
    if (state.tournament.status === 'completed') { finished = state.tournament; break; }
    if (!state.activePlayerId) { await pause(600); continue; }
    const actor = players.find(u => u.id === state.activePlayerId);
    await api(table + '/action',actor.token,{action:'all_in'});
  }
  assert(finished && finished.prizePool === 200 && finished.eliminated.length === 1);
  assert.equal((await api(route)).winnerId, finished.winnerId);
  for (const u of players) {
    const w = await wallet(u);
    assert.equal(w.pending,0);
    assert.equal(w.balance,u.id === finished.winnerId ? 10100 : 9900);
    const score = (await api('players/me/statistics?gameType=tournament',u.token)).statistics[0];
    const tournamentStats=await api('players/me/statistics/advanced?format=tournament',u.token);
    assert.equal(tournamentStats.summary.handsPlayed,score.handsPlayed);
    assert.equal(tournamentStats.summary.netChips,score.winnings);
    assert.equal(tournamentStats.summary.vpip,100);
    assert.equal(score.tournamentsPlayed,1);
    const ranked = await api('rankings/me?ladder=tournament',u.token);
    assert.equal(ranked.games,1);
    assert.equal(ranked.rating,u.id===finished.winnerId?1050:950);
    assert.equal(ranked.rank,null);
    assert.equal((await api('rankings/me',u.token)).games,0);
    assert.equal(score.tournamentsWon,Number(finished.winnerId === u.id));
    assert.equal(score.winnings,w.balance - 10000);
    assert.equal((await api('players/me/statistics?gameType=cash',u.token)).statistics[0].handsPlayed,0);
  }
  console.log('PASS full payout, elimination and tournament statistics isolated from cash results');
  const hands = await api('players/me/hands?limit=1',a.token);
  const hand = hands.history[0];
  assert.equal(hand.tableId,event.id);
  assert.equal(hand.showdown.length,2);
  assert.equal(hand.format,'tournament');
  assert(!('deck' in hand));
  const path = 'games/' + hand.gameId + '/history';
  assert.deepEqual((await api(path,b.token)).history[0],hand);
  await api(path,viewer.token,null,404);
  const replayPath = 'games/' + hand.gameId + '/replay';
  await api(replayPath,viewer.token,null,404);
  await api(replayPath.replace('/replay','/equity?decision=0'),viewer.token,null,404);
  const end = await api(replayPath,a.token);
  assert.equal(end.format,'tournament');
  assert.equal(end.hero.source,'private');
  assert.deepEqual(end.hero.cards,hand.showdown.find(s=>s.playerId===a.id).cards);
  assert.deepEqual(end.settlement.winners,hand.winners);
  console.log('PASS tournament replay, wallet-independent awards and spectator denial');
  await api(path,null,null,401);
  const query='players/me/hands?';
  assert.deepEqual((await api(query+'format=tournament&gameType=texas_holdem&tableId='+event.id+'&limit=1',a.token)).history,[hand]);
  for(const filter of ['format=cash','gameType=omaha','tableId='+crypto.randomUUID()])
    assert.deepEqual((await api(query+filter,a.token)).history,[]);
  for(const filter of ['limit=0','format=omaha','gameType=stud','tableId=..','unknown=x','limit=1&limit=2'])
    assert.equal((await api(query+filter,a.token,null,400)).field,filter.split('=')[0]);
  const health = await api('monitoring/summary');
  assert(health.handsLastHour > 0 && health.checkedAt > 0);
  console.log('PASS participant history, outsider isolation and aggregate monitoring');
}

async function main() {
  await require('./inbox-cases.cjs')({host,agent,api});
  if(process.argv.includes('--inbox-only'))return;
  const spec = await api('openapi.json');
  assert(spec.paths['/api/notifications/watch'].get);
  for (const name of ['achievements','profiles/me/badges','status','players/me/status','players/me/progression','profiles/{id}/achievements','tournaments','games/{gameId}/history','players/me/hands','monitoring/summary','wallet','wallet/buyin','profiles/me','friends','lobby/tables','players/{id}/statistics'])
    assert(spec.paths['/api/' + name], 'Missing OpenAPI path ' + name);
  await require('./challenge-cases.cjs')({api,extraUser,spec});
  await require('./ranking-cases.cjs')({host,api,spec,extraUser});
  await require('./statistics-cases.cjs')({api,extraUser,spec});
  await require('./stabilization-cases.cjs')({host,agent,api,extraUser});
  const verifyExpiry=await require('./matchmaking-cases.cjs')({host,agent,api,extraUser,connect,wait,pause});
  await browserWallet();
  await api('players/me', null, null, 401);
  const a = await user(),
    b = await user();
  const table = await api('tables', a.token, {
    name: 'QA ' + crypto.randomUUID().slice(0, 10),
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
  await policyCloses(id,false);
  await omaha(table.config);
  await discovery(a, b, table);
  await api('players/me', a.token, {username:b.username.toUpperCase()}, 409, 'PUT');
  await api('players/me', a.token, {email:b.username+'@example.invalid'}, 409, 'PUT');
  assert.equal((await api('players/me', a.token)).username, a.username);
  await social(a, b);
  await wallet(a, id);
  await api('wallet/balance', b.token);
  await api('wallet/transfer', a.token, { toPlayerId: b.id, amount: 20 });
  assert.equal((await api('wallet/balance', b.token)).balance, 10020);
  assert.equal((await api('wallet/balance', a.token)).balance, 9980);
  console.log('PASS chip transfer and both balances');
  await api('profiles/me', b.token, { isPublic: true }, 200, 'PUT');
  await require('./progression-cases.cjs')({api,host,agent,a,b,play:()=>play([a,b],id)});
  assert.equal((await api('friends', a.token)).friends[0].isOnline, false);
  const own = (await api('players/' + a.id + '/statistics', a.token)).statistics[0];
  const peer = (await api('players/' + b.id + '/statistics', a.token)).statistics[0];
  assert.equal(own.handsPlayed, 2);
  assert.equal(own.winnings + peer.winnings, 0);
  assert.equal(own.winRateUnit,'BB/100');
  assert.equal(own.winRate,own.bigBlindsPer100);
  assert.equal(own.handsWonPercent,Math.round(10000*own.handsWon/own.handsPlayed)/100);
  const board = async () => (await api('leaderboards?playerIds=' + a.id + ',' + b.id)).leaderboard;
  assert.deepEqual(
    (await board()).map(r => r.playerId),
    [b.id]
  );
  await api('profiles/me', b.token, { isPublic: false }, 200, 'PUT');
  assert.deepEqual(await board(), []);
  const stats = (await api('lobby/tables?search=' + encodeURIComponent(table.config.name)))
    .tables[0].statistics;
  assert.deepEqual(stats, { avgPot: 3, handsPerHour: 2, playersPerFlop: 1 });
  console.log('PASS live presence, statistics, public-only rankings and live table metrics');
  const page = await api('players/me/hands?limit=1',a.token);
  assert.equal(page.pagination.hasMore,true);
  assert.deepEqual(page.history[0].showdown,[]);
  const folded = page.history[0];
  assert.deepEqual(folded.refunds, [{playerId:folded.bigBlindId, amount:1}]);
  assert.equal(folded.pot, 2);
  assert.deepEqual(folded.winners, [{playerId:folded.bigBlindId, amount:2}]);
  const replay = await api('games/'+folded.gameId+'/replay', b.token);
  assert.deepEqual(replay.settlement.refunds, folded.refunds);
  assert.equal(replay.settlement.pot, 2);
  assert(replay.settlement.players.every(p => p.paid === 1));
  console.log('PASS uncalled blind returned once in history and replay');
  const earlier = (await api('players/me/hands?limit=1&offset=1',a.token)).history[0];
  assert.equal(earlier.tableName,table.config.name);
  assert.deepEqual(earlier.players.map(p=>p.seat),[0,1]);
  for(const u of [a,b])assert.equal(earlier.players.find(p=>p.id===u.id).username,u.username);
  assert.deepEqual(earlier.blindPosts,[
    {type:'small_blind',playerId:earlier.smallBlindId,amount:1},
    {type:'big_blind',playerId:earlier.bigBlindId,amount:2}
  ]);
  await api('games/not-a-uuid/history',a.token,null,400);
  await api('games/'+crypto.randomUUID()+'/history',a.token,null,404);
  console.log('PASS participant usernames, seat order, actual blind posts and history response contract');
  assert.equal(earlier.actions.length,8);
  assert.equal(earlier.showdown.length,2);
  assert.equal(earlier.pot,4);
  const review = 'games/'+earlier.gameId+'/';
  const view = await api(review+'replay',a.token);
  const result = await api(review+'equity?decision='+view.decisions.at(-1),a.token);
  assert.equal(result.method,'exact');
  assert.equal(result.trials,990);
  assert.equal(result.phase,'river');
  assert.equal(result.equity,(result.wins+result.ties/2)/990);
  assert.deepEqual(result.board,earlier.communityCards);
  console.log('PASS Hold’em river equity over all 990 opponent hands');
  const reader = await extraUser();
  const read = i => review + (i % 2 ? 'replay' : 'equity?decision=0');
  try {
    assert.equal((await api('games/invalid/replay',reader.token,null,400)).code,'INVALID_REPLAY_QUERY');
    for (let batch = 0; batch < 6; batch++) {
      await Promise.all(Array.from({length:5},async (_,i) => {
        const err = await api(read(batch*5+i),reader.token,null,404);
        assert.equal(err.code,'HAND_NOT_FOUND');
      }));
    }
    await Promise.all(Array.from({length:8},async (_,i) => {
      const err = await api(read(i),reader.token,null,429);
      assert.equal(err.code,'RATE_LIMIT_EXCEEDED');
    }));
    assert.equal((await api(review+'replay',a.token)).gameId,earlier.gameId);
    console.log('PASS shared replay and equity budget, 30 misses, eight concurrent refusals and player isolation');
  } finally {
    await api('auth/logout',reader.token,{});
  }
  assert.equal(own.trackedHands,2);
  assert.equal(own.showdowns,1);
  console.log('PASS paginated cash history, folded-card privacy and tracked statistics');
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
  await shortBlindHistory();
  await phaseTwo();
  await multiTableEvents();
  await verifyExpiry();
}
// Start this probe against the old staging build just before uploading a new bundle.
// Only synthetic accounts and an isolated private table are used.
async function checkRedeploy(expected) {
  assert(process.argv[2] === 'stage' && /^[a-f0-9]{12}$/.test(expected));
  const version = async () => (await api('health?probe=' + crypto.randomUUID())).version;
  assert.notEqual(await version(), expected, 'Target build is already active');
  const people = await Promise.all(Array.from({ length: 3 }, extraUser));
  const [a, b, c] = people;
  const { tableId } = await api('tables', a.token, {
    name: 'Staging recovery ' + crypto.randomUUID().slice(0, 6),
    gameType: 'texas_holdem',
    bettingStructure: 'no_limit',
    gameFormat: 'cash',
    maxPlayers: 6,
    minBuyIn: 20,
    maxBuyIn: 200,
    smallBlind: 1,
    bigBlind: 2,
    isPrivate: true,
    timeBank: 120,
  });
  const path = 'tables/' + tableId;
  const state = () => api(path + '?probe=' + crypto.randomUUID());
  const seated = [];
  async function join(u) {
    await api(path + '/join', u.token, { buyIn: 100 });
    seated.push(u);
  }
  try {
    await join(a);
    await join(b);
    await Promise.all([connect(a, tableId), connect(b, tableId)]);
    const existing = await state();
    const paths = (await api('openapi.json')).paths;
    const wasTracking = !!paths['/api/players/me/progression'];
    const hadChallenges = !!paths['/api/players/me/challenges'];
    await api(path + '/action', seated.find(u => u.id === existing.activePlayerId).token, {action:'fold'});
    let initial = await state();
    for (let i=0;i<30 && (!initial.activePlayerId || initial.gameState?.gameId===existing.gameState.gameId);i++){
      await pause(300);
      initial=await state();
    }
    assert(initial.gameState.gameId && initial.activePlayerId);
    assert.notEqual(initial.gameState.gameId,existing.gameState.gameId);
    console.log('READY funded staging hand underway');
    process.send?.('funded');
    await require('./rollout.cjs').waitForRollout(async () => {
      if ((await version()) !== expected) return false;
      // Probe the exact read route without credentials. A pre-6D edge has no
      // route, while the new Worker must reject anonymous access with 401.
      const probe = await fetch(host + '/api/players/me/challenges?probe=' + crypto.randomUUID(), {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000),
      });
      await probe.body?.cancel();
      if (probe.status === 404) return false;
      assert.equal(probe.status, 401);
      return true;
    }, pause);
    console.log('PASS staging version and private route stable for 20 seconds');
    for (const u of seated) {
      if (u.socket.readyState !== WebSocket.OPEN) await connect(u, tableId);
    }
    let now = await state();
    assert.equal(now.gameState.gameId, initial.gameState.gameId);
    assert.equal(now.activePlayerId, initial.activePlayerId);
    console.log('PASS same hand and actor after deployment');
    const oldGame = 'games/'+existing.gameState.gameId+'/';
    const previous = await api(oldGame+'replay',seated[0].token);
    assert.equal(previous.actions[0].action,'fold');
    if (previous.hero.source==='unavailable') {
      assert.deepEqual(previous.hero.cards,[]);
      const original = seated.find(u=>u.id===existing.activePlayerId);
      assert.equal((await api(oldGame+'equity?decision=0',original.token,null,422)).code,'CARDS_UNAVAILABLE');
    }
    console.log('PASS replay across staging upgrade with pre-deployment fold history');
    const progress = u => api('players/me/progression',u.token);
    for(const u of seated){
      const before=await progress(u);
      assert.equal(before.totals.cashHands,1);
      const board=await api('players/me/challenges',u.token);
      assert.equal(board.stars,Number(hadChallenges));
      const report=await api('players/me/statistics/advanced',u.token);
      assert.equal(report.summary.handsPlayed,1);
      assert.equal(report.summary.vpip,0);
      const first=before.achievements.find(x=>x.id==='first-hand');
      assert(first.unlocked && first.imported===!wasTracking);
      if(!wasTracking)assert.equal(first.unlockedAt,null);
    }
    const actor = seated.find(u => u.id === now.activePlayerId);
    await api(path + '/action', actor.token, { action: 'fold' });
    for (let i = 0; i < 25; i++) {
      now = await state();
      if (now.gameState?.gameId !== initial.gameState.gameId && now.activePlayerId) break;
      await pause(300);
    }
    assert(now.activePlayerId && now.gameState?.gameId);
    assert.notEqual(now.gameState.gameId, initial.gameState.gameId);
    console.log('PASS next hand dealt');
    for(const u of seated){
      const current=await progress(u);
      assert.equal(current.totals.cashHands,2);
      const board=await api('players/me/challenges',u.token);
      assert.deepEqual(board.inventory.map(c=>c.id),['regular']);
      if(!hadChallenges)assert.equal(board.stars,1);
      const stats=await api('players/me/statistics/advanced',u.token);
      assert.equal(stats.summary.handsPlayed,2);
      assert.equal(stats.summary.pfr,0);
      assert.equal(stats.summary.netChips,0);
      assert.deepEqual(stats.positions.map(row => row.position), ['BTN/SB', 'BB']);
      assert.equal(current.xp,10+5*current.totals.cashWins);
      assert.equal(current.achievements.find(x=>x.id==='first-hand').imported,!wasTracking);
    }
    console.log('PASS challenge rollout preserves existing XP and credits the first newly settled hand once');
    console.log('PASS retained and post-deploy hands counted once with button-first position order');
    console.log('PASS pre-upgrade hand credited once, next hand earned XP and badge history preserved');
    await join(c);
    assert.equal((await state()).playerCount, 3);
    console.log('PASS funded third seat');
  } finally {
    for (const u of seated) u.socket?.close();
    for (const u of seated) await api(path + '/leave', u.token, {});
    const wallets = await Promise.all(people.map(u => api('wallet/balance', u.token)));
    assert.equal(wallets.reduce((total, w) => total + w.balance, 0), 30000);
    assert(wallets.every(w => w.pending === 0));
    console.log('PASS all 30000 chips accounted for, no holds');
  }
}

const run = process.argv[3] === 'redeploy' ? checkRedeploy(process.argv[4]) : main();
run.catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
