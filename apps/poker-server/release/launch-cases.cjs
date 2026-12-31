const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const WebSocket = require('ws');

module.exports = async function launchCases({
  staff,
  request,
  origin,
  admin,
  moderator,
  register,
  config,
}) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(origin.hostname)
  );
  await staff('launch', moderator, null, 403);
  await staff('launch', moderator, {}, 403);
  await request('admin/launch', null, null, 401);
  const view = () => staff('launch', admin);
  const { policy, status } = await view();
  assert.equal(policy.registration, 'open');
  assert.equal(policy.maintenance, null);
  assert.equal(policy.financialFreeze, false);
  assert.equal(policy.concurrentPlayers, null);
  assert(Object.values(policy.features).every(Boolean));
  const reason = 'Isolated launch verification';
  const change = (body, expected = 200) => staff('launch', admin, { ...body, reason }, expected);
  let revision = status.revision;
  const write = async data => {
    const saved = await change({ ...data, revision });
    revision = saved.revision;
    assert.equal(saved.notified, true);
  };
  const publish = patch => write({ action: 'publish', policy: { ...policy, ...patch } });
  const invites = [];
  const issue = async maxUses => {
    const item = await change({
      action: 'invite',
      cohort: 'preview',
      expires: Date.now() + 60000,
      maxUses,
    });
    invites.push(item.id);
    return item;
  };
  const account = inviteCode => {
    const username = 'beta' + crypto.randomUUID().slice(0, 9);
    return {
      username,
      password: crypto.randomUUID() + '!Sk3',
      email: username + '@example.invalid',
      inviteCode,
    };
  };
  const signup = (code, expected) => request('auth/register', null, account(code), expected);
  const ordinary = await register();
  const sockets = [];
  try {
    await change(
      { action: 'publish', revision, policy: { ...policy, concurrentPlayers: -1 } },
      400
    );
    await change({ action: 'invite', cohort: 'test', maxUses: 1, expires: Date.now() - 1000 }, 400);
    await signup('', 200);
    await signup('f'.repeat(32), 200);
    const optional = await issue(1);
    await signup(optional.code, 200);
    await signup(optional.code, 200);
    assert.equal((await staff('launch?invite=' + optional.id, admin)).length, 1);
    console.log('PASS open registration ignores empty, unknown and spent invites and redeems a valid code once');
    await publish({ registration: 'closed' });
    assert.equal((await signup(null, 403)).code, 'REGISTRATION_CLOSED');
    const audit = await staff('audit', admin);
    assert(
      audit.some(
        row =>
          row.action === 'launch/publish' &&
          row.actor === admin.id &&
          row.target === String(revision) &&
          row.outcome === 'applied'
      )
    );
    await change({ action: 'rollback', revision: revision - 1, target: 0 }, 409);
    const registered=(await view()).counts.registeredToday;
    await publish({registrationsPerDay:registered+1});
    const admissions=await Promise.all([1,2].map(async()=> (await fetch(new URL('/api/auth/register',origin),{
      method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify(account())
    })).status));
    assert.deepEqual(admissions.sort(),[200,409]);
    assert.equal((await view()).counts.registeredToday,registered+1);
    await publish({ registrationsPerDay: 1 });
    assert.equal((await signup(undefined, 409)).code, 'REGISTRATION_LIMIT');
    const single = await issue(1),
      multi = await issue(3);
    const features = Object.fromEntries(Object.keys(policy.features).map(k => [k, false]));
    await publish({
      registration: 'invite',
      features,
      cohorts: { preview: ['newTables', 'deposits'] },
    });
    assert.equal((await signup(undefined, 403)).code, 'INVITE_REQUIRED');
    assert.equal((await signup('f'.repeat(32), 403)).code, 'INVITE_INVALID');
    const race = await Promise.all(
      [1, 2].map(async () => {
        const result = await fetch(new URL('/api/auth/register', origin), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(account(single.code)),
        });
        return result.status;
      })
    );
    assert.deepEqual(race.sort(), [200, 403]);
    const [x, y] = await Promise.all([signup(multi.code), signup(multi.code)]);
    const invited = { id: x.user.id, token: x.tokens.accessToken };
    const other = { id: y.user.id, token: y.tokens.accessToken };
    assert.equal((await staff('launch?invite=' + multi.id, admin)).length, 2);
    const snap = await view();
    assert(!JSON.stringify(snap).includes(single.code));
    assert.equal(snap.invites.find(i => i.id === multi.id).uses, 2);
    await change({ action: 'revoke', id: multi.id });
    invites.pop();
    assert.equal((await signup(multi.code, 403)).code, 'INVITE_INVALID');
    const publicStatus = await fetch(new URL('/api/status', origin));
    assert.match(publicStatus.headers.get('cache-control'), /no-store/);
    assert.equal(publicStatus.headers.get('access-control-allow-origin'), '*');
    assert.equal((await publicStatus.json()).data.features.newTables, false);
    await request('players/me/status', null, null, 401);
    assert.equal((await request('players/me/status', invited)).features.newTables, true);
    const event = { name: 'Launch check', buyIn: 100, maxPlayers: 3 };
    for (const [path, body] of [
      ['tables', config],
      ['tournaments', event],
      ['wallet/deposit', { amount: 20 }],
      ['wallet/transfer', { amount: 20 }],
    ]) {
      assert.equal((await request(path, ordinary, body, 403)).code, 'FEATURE_DISABLED');
    }
    const room = await request('tables', invited, {
      ...config,
      isPrivate: false,
      password: undefined,
    });
    const table = 'tables/' + room.tableId;
    const socket = new WebSocket(
      origin.origin.replace(/^http/, 'ws') + '/?tableId=' + room.tableId + '&token=' + invited.token
    );
    sockets.push(socket);
    const messages = [];
    socket.on('message', raw => messages.push(JSON.parse(raw)));
    socket.on('error', () => {});
    const wait = async (type, predicate = () => true) => {
      for (let i = 0; i < 160; i++) {
        const found = messages.find(m => m.type === type && predicate(m.payload));
        if (found) return found.payload;
        await sleep(75);
      }
      throw Error('Missing launch message ' + type);
    };
    await wait('connection_established');
    socket.send(JSON.stringify({ type: 'chat_message', payload: { message: 'test' } }));
    await wait('error', v => v.code === 'FEATURE_DISABLED');
    await publish({ financialFreeze: true });
    assert.equal((await request('matchmaking/quick-seat',invited,{idempotencyKey:crypto.randomUUID()},503)).code,'FINANCIAL_FREEZE');
    for (const path of [
      'wallet/deposit',
      'wallet/withdraw',
      'wallet/buyin',
      'wallet/cashout',
      'wallet/transfer',
      table + '/join',
    ]) {
      assert.equal(
        (await request(path, invited, { amount: 20, buyIn: 100 }, 503)).code,
        'FINANCIAL_FREEZE'
      );
    }
    const base = (await view()).counts.concurrentPlayers;
    await publish({ concurrentPlayers: base + 1 });
    const raceTables=await Promise.all([ordinary,other].map(async member=>'tables/'+(await request('tables',member,{...config,isPrivate:false,password:undefined})).tableId));
    const results=await Promise.all([ordinary,other].map(async (member,i)=>{
      const res=await fetch(new URL('/api/'+raceTables[i]+'/join',origin),{method:'POST',
       headers:{'Content-Type':'application/json',Authorization:'Bearer '+member.token},body:JSON.stringify({buyIn:100})});
      return res.status;
    }));
    assert.deepEqual(results.slice().sort(),[200,409]);
    const winner=results.indexOf(200);
    assert.equal((await view()).counts.concurrentPlayers,base+1);
    await request(raceTables[winner]+'/leave',[ordinary,other][winner],{});
    assert.equal((await view()).counts.concurrentPlayers,base);
    console.log('PASS simultaneous registrations and funded seats respect final slots and allow settlement');
    await request(table + '/join', invited, { buyIn: 100 });
    assert.equal(
      (await request(table + '/join', other, { buyIn: 100 }, 409)).code,
      'PLAYER_CAPACITY'
    );
    assert.equal((await request('wallet/balance', other)).balance, 10000);
    const second =
      'tables/' +
      (await request('tables', invited, { ...config, isPrivate: false, password: undefined }))
        .tableId;
    await request(second + '/join', invited, { buyIn: 100 });
    assert.equal((await view()).counts.concurrentPlayers, base + 1);
    await request(second + '/leave', invited, {});
    await publish({});
    await request(table + '/join', other, { buyIn: 100 });
    const before = (await staff(table, admin)).tables[0];
    const actor = [invited, other].find(u => u.id === before.activePlayerId);
    assert(actor);
    const entrants = [ordinary, await register()];
    const competition = await request('tournaments', ordinary, { ...event, maxPlayers: 2 });
    const board = 'tables/' + competition.tableId;
    for (const u of entrants) await request('tournaments/' + competition.id + '/register', u, {});
    const turn = (await request(board)).activePlayerId;
    assert(turn);
    const start = Date.now() + 4500;
    await publish({
      maintenance: { start, end: start + 35000, message: 'Scheduled verification' },
    });
    await wait('service_status', v => v.revision === revision && !v.maintenance.active);
    await wait('service_status', v => v.revision === revision && v.maintenance.active);
    assert.equal((await request('status')).maintenance.active, true);
    assert.equal((await request('matchmaking/queue',invited,{},503)).code,'MAINTENANCE');
    assert.equal((await request('tables', ordinary, config, 503)).code, 'MAINTENANCE');
    assert.equal((await request('tournaments', ordinary, event, 503)).code, 'MAINTENANCE');
    assert.equal((await signup(undefined, 503)).code, 'MAINTENANCE');
    await request(
      board + '/action',
      entrants.find(u => u.id === turn),
      { action: 'fold' }
    );
    await request(table + '/action', actor, { action: 'fold' });
    await wait('hand_complete');
    assert.equal((await staff(table, admin)).tables[0].players.length, 0);
    const balances = await Promise.all([invited, other].map(u => request('wallet/balance', u)));
    assert.equal(balances[0].balance + balances[1].balance, 20000);
    await sleep(4000);
    const paused = await request(board);
    assert.equal(paused.tournament.handNumber, 1);
    assert.equal(paused.tournament.status, 'running');
    assert.equal((await view()).counts.concurrentPlayers, base + 2);
    await write({ action: 'rollback', target: status.revision });
    await wait('service_status', v => v.revision === revision && !v.maintenance);
    assert.deepEqual((await view()).policy, policy);
    // The first small blind folded before the pause. Mirror that fold after
    // the button moves so both players have 100 again. With unequal stacks
    // the shorter stack can keep doubling up without ending the tournament.
    let finished, resumed = false;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const state = await request(board);
      if (state.tournament.status === 'completed') {
        finished = state.tournament;
        break;
      }
      if (!state.activePlayerId) {
        await sleep(600);
        continue;
      }
      assert.equal(state.players.reduce((sum, p) => sum + p.chips, state.pot), 200);
      if (!resumed) {
        assert.equal(state.tournament.handNumber, 2);
        assert.notEqual(state.activePlayerId, turn);
        await request(board + '/action', entrants.find(u => u.id === state.activePlayerId), { action: 'fold' });
        resumed = true;
        continue;
      }
      await request(
        board + '/action',
        entrants.find(u => u.id === state.activePlayerId),
        { action: 'all_in' }
      );
    }
    assert(resumed, 'Tournament did not resume after rollback');
    assert(finished, 'Tournament did not settle within 60 seconds after rollback');
    assert.equal(finished.prizePool, 200);
    assert.equal((await view()).counts.concurrentPlayers, base);
    const funds = await Promise.all(entrants.map(u => request('wallet/balance', u)));
    assert.equal(funds[0].balance + funds[1].balance, 20000);
    console.log(
      'PASS tournament pauses between hands, resumes after rollback and pays the full prize pool'
    );
    console.log(
      'PASS launch roles, invitation race, quotas, cohorts, feature and wallet gates, scheduled socket drain, chip settlement and rollback'
    );
  } finally {
    for (const ws of sockets) ws.close();
    if (
      revision !== status.revision &&
      JSON.stringify((await view()).policy) !== JSON.stringify(policy)
    )
      await write({ action: 'rollback', target: status.revision });
    for (const id of invites) await change({ action: 'revoke', id });
  }
};
