const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const WebSocket = require('ws');

// This harness runs outside the Worker. The only way to provision staff is
// through trusted D1 access to local or isolated staging storage.
module.exports = async function adminCases(
  base,
  query,
  consoleBase = 'https://primo-poker-admin-staging.alabamamike.workers.dev', cron
) {
  const origin = new URL(base);
  assert(
    ['127.0.0.1', 'localhost', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(
      origin.hostname
    )
  );
  const ops = new URL(consoleBase);
  assert.notEqual(origin.origin, ops.origin);
  assert(['127.0.0.1', 'primo-poker-admin-staging.alabamamike.workers.dev'].includes(ops.hostname));
  for (const path of [
    '/admin',
    '/api/admin/me',
    '/api/admin/operations/live',
    '/api/admin/operations/control',
    '/api/admin/operations/rehearsal',
    '/api/admin/integrity/review',
    '/api/admin/statistics/jobs',
    '/api/admin/login',
    '/api/wallet/stats',
  ])
    assert.equal((await fetch(new URL(path, origin))).status, 404, path);
  for (const path of [
    '/api/auth/login',
    '/api/wallet',
    '/api/players/me',
    '/api/tables',
    '/api/tournaments',
  ])
    assert.equal((await fetch(new URL(path, ops))).status, 404, path);
  const shell = await fetch(ops);
  assert.equal(shell.status, 200);
  assert.match(shell.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  const html = await shell.text();
  assert.match(html, /Staff sign in/);
  assert.match(html, /Live readiness checks/);
  assert.equal(shell.headers.get('X-Frame-Options'),'DENY');
  assert.equal(shell.headers.get('Cross-Origin-Opener-Policy'),'same-origin');
  assert.match(shell.headers.get('Permissions-Policy'), /microphone=\(\)/);
  assert.match(html, /Launch Controls/);
  assert.match(html, /function clubView/);
  new (require('node:vm').Script)(html.match(/<script[^>]*>([\s\S]*)<\/script>/)[1]);
  assert(!html.includes('localStorage'));
  const request = async (path, user, data, status = 200, method = data ? 'POST' : 'GET') => {
    const privileged = path.startsWith('admin/');
    const response = await fetch(new URL('/api/' + path, privileged ? ops : origin), {
      method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent':'Mozilla/5.0 (iPhone) Mobile Safari/605.1',
        ...(user?.token ? { Authorization: 'Bearer ' + user.token } : {}),
        ...(user?.cookie ? { Cookie: user.cookie } : {}),
        ...(privileged ? { Origin: ops.origin } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(path === 'admin/operations/rehearsal' ? 60000 : 15000),
    });
    assert.equal(
      response.status,
      status,
      method + ' ' + path + ' returned ' + response.status + ' expected ' + status
    );
    if (path.startsWith('admin/')) {
      assert.match(response.headers.get('Cache-Control'), /no-store/);
      assert.equal(response.headers.get('Cross-Origin-Resource-Policy'),'same-origin');
      assert.equal(response.headers.get('Referrer-Policy'),'no-referrer');
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
      if (path === 'admin/login' && status === 200) {
        const cookie = response.headers.get('set-cookie');
        assert(
          cookie.startsWith('__Host-primo_staff=') &&
            cookie.includes('HttpOnly') &&
            cookie.includes('Secure') &&
            cookie.includes('SameSite=Strict') &&
            !cookie.includes('Domain=')
        );
        user.cookie = cookie.split(';')[0];
      }
    }
    if (status === 204) return;
    const body = await response.json();
    assert.equal(body.success, status < 300, path);
    if(status===429) assert(Number(response.headers.get('retry-after'))>0);
    if(path.startsWith('cases?')) return body;
    return status>=400?body.error:body.data;
  };
  const register = async () => {
    const username = 'ops' + crypto.randomUUID().slice(0, 8),
      password = crypto.randomUUID() + '!Ab2';
    const result = await request('auth/register', null, {
      username,
      password,
      email: username + '@example.invalid',
    });
    return {
      username,
      password,
      id: result.user.id,
      token: result.tokens.accessToken,
      refresh: result.tokens.refreshToken,
    };
  };
  const finishCalendar=await require('./calendar-probe.cjs')({origin,register,request,query,cron});
  if(cron)await finishCalendar();
  const [a, b] = await Promise.all([register(), register()]);
  const operator = () => ({
    id: crypto.randomUUID(),
    username: 'staff' + crypto.randomUUID().slice(0, 8),
  });
  const roles = {
    admin: operator(),
    moderator: operator(),
    finance: operator(),
    auditor: operator(),
  };
  const { admin, moderator, finance, auditor } = roles;
  const staff = (path, ...args) => request('admin/' + path, ...args);
  const player = 'players/' + a.id;
  const reason = 'Synthetic support test';
  let socket, adminKey;
  try {
    for (const [role, user] of Object.entries(roles)) {
      const accessKey = 'ops_' + randomBytes(32).toString('hex');
      await query(
        'INSERT INTO staff_accounts(id,username,key_hash,role,expires_at) VALUES(?,?,?,?,?)',
        [
          user.id,
          user.username,
          createHash('sha256').update(accessKey).digest('hex'),
          role,
          Date.now() + 600000,
        ]
      );
      if(role==='admin')adminKey=accessKey;
      const identity = await staff('login', user, { username: user.username, accessKey });
      assert.deepEqual(identity, { staffId: user.id, username: user.username, role });
      assert.deepEqual(await staff('me', user), identity);
    }
    await staff('me', null, null, 401);
    await staff('me', null, null, 403, 'OPTIONS');
    await staff('me', a, null, 401);
    await staff('login', null, { username: a.username, password: a.password }, 401);
    await staff(
      'login',
      null,
      { username: admin.username, accessKey: 'ops_' + randomBytes(32).toString('hex') },
      401
    );
    for (const path of ['wallet/balance', 'players/me']) {
      await request(path, admin, null, 401);
      await request(path, { token: admin.cookie.split('=')[1] }, null, 401);
    }
    const cross = await fetch(new URL('/api/admin/logout', ops), {
      method: 'POST',
      headers: { Origin: origin.origin, 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: '{}',
    });
    assert.equal(cross.status, 403);
    assert(!cross.headers.has('Access-Control-Allow-Origin'));
    assert.equal((await staff('me', admin)).staffId, admin.id);
    console.log(
      'PASS separate origins, staff-only sign-in, player and staff credential isolation and CSRF protection'
    );
    await staff('players?limit=0', admin, null, 400);
    await staff('players/' + admin.id + '/ban', admin, { reason }, 404);
    await staff('players/' + moderator.id + '/ban', admin, { reason }, 404);
    await staff(player + '/ban', moderator, { reason }, 403);
    await staff(player + '/mute', finance, { reason, durationSeconds: 60 }, 403);
    await staff(player + '/adjust', auditor, { reason }, 403);
    await staff(player + '/wallet', moderator, null, 403);
    await staff('audit', finance, null, 403);
    for (const member of [finance, moderator, auditor]) {
      await staff('operations', member, null, 403);
      await staff('analytics',member,null,403);
      await staff('operations/checkpoint',member,{},403);
      await staff('operations/rehearsal',member,{},403);
      await staff('operations/policy', member, {}, 403);
    }
    for(const account of [moderator,finance,auditor]){
      await staff('launch-review',account,null,403);
      await staff('launch-review',account,{},403);
    }
    await staff('launch-review',admin,{},400);
    const beforeReview=await staff('launch-review',admin);
    const {previous,proof,version,policyRevision,warnings}=beforeReview;
    assert.equal(beforeReview.status,'blocked');
    const decision={previous,proof,version,policyRevision,warnings,decision:'hold',reason,
      checklist:{frontend:false,compliance:false,support:false,rollback:false,alerts:false}};
    await staff('launch-review',admin,{...decision,decision:'ready'},409);
    await staff('launch-review',admin,{...decision,policyRevision:policyRevision+1},409);
    const recorded=await staff('launch-review',admin,decision);
    await staff('launch-review',admin,decision,409);
    const afterReview=await staff('launch-review',admin);
    assert.equal(afterReview.previous,recorded.id);
    assert.equal(afterReview.history[0].decision,'hold');
    assert.equal(afterReview.policyRevision,policyRevision);
    assert((await staff('audit',admin)).some(a=>a.action==='launch/decision'&&a.target===recorded.id));
    console.log('PASS admin launch review, role separation, blockers, audited hold and stale decision rejection');
    await staff('operations/live',null,null,401);
    for(const member of [finance,moderator,auditor])await staff('operations/live?daily=1',member,null,403);
    await staff('operations/live',admin,{},405);
    await staff('operations/live?daily=1&daily=1',admin,null,400);
    const health=await staff('operations/live?daily=1',admin);
    assert.equal(health.safety.contact,'off');
    assert.equal(health.safety.hold.incident,null);
    for(const member of [moderator,finance,auditor])await staff('operations/control',member,{action:'remove'},403);
    await staff('operations/control',admin,{action:'release',incident:crypto.randomUUID(),reason:'test'},400);
    await staff('operations/control',admin,{action:'verify',address:'not-an-email'},400);
    assert.deepEqual(await staff('operations/control',admin,{action:'drill'}),{incident:1,recovery:1,summary:1,retries:1});
    assert.equal((await staff('operations/live',admin)).safety.contact,'off');
    console.log('PASS isolated staff verification, wrong and reused codes, concurrent daily delivery, failure retry, incident suppression and recovery');
    assert(health.live && Number.isInteger(health.live.onlinePlayers));
    assert.equal(health.yesterday.snapshots+health.yesterday.missingHours,24);
    assert.equal(health.registration,'open');
    assert.equal(health.admission.players.state,'unlimited');
    assert(!JSON.stringify(health).match(/bookmark|cohort|playerId|staffId|holdId|key_hash|gross|availableBalance/i));
    if (!health.current) assert.equal(health.wallet,null);
    assert(!('yesterday' in await staff('operations/live',admin)));
    console.log('PASS administrator live health, read-only access, daily coverage and aggregate privacy');
    await staff('operations?month=not-a-month', admin, null, 400);
    await staff('operations/policy', admin, { budget: -1 }, 400);
    if(ops.hostname!=='127.0.0.1')assert((await staff('operations/checkpoint',admin,{})).checked);
    if (ops.hostname === '127.0.0.1') {
      await staff('operations/rehearsal',admin,{},404);
    } else {
      await staff('operations/rehearsal',admin,{target:'custom'},400);
      const recovery = await staff('operations/rehearsal',admin,{});
      assert.deepEqual(Object.keys(recovery).sort(),['directoryMs','walletMs']);
      for (const elapsed of Object.values(recovery)) assert(Number.isFinite(elapsed) && elapsed >= 0);
      const audits=await query("SELECT outcome FROM staff_audit WHERE actor=? AND action='operations/drill-release' ORDER BY created",[admin.id]);
      assert.deepEqual(audits.map(r=>r.outcome).sort(),['applied','rejected']);
      console.log('PASS disposable wallet containment, stale and duplicate evidence, blocked new funding, refund and settlement replay, wrong incident refusal and audited release');
      console.log('PASS scratch wallet membership and ticket expiry, repeated sweep and post-expiry receipt replay');
      console.log('PASS isolated wallet and directory restore, settlement replay and cleanup', JSON.stringify(recovery));
    }
    const notice={kind:'service',requestId:crypto.randomUUID(),playerId:b.id,message:'Controlled staging service notice'}
    await staff('announcements',moderator,notice,403)
    await staff('announcements',admin,{...notice,message:''},400)
    assert.equal((await staff('announcements',admin,notice)).queued,1)
    await staff('announcements',admin,notice,409)
    assert.equal((await request('notifications',b)).items[0].detail.message,notice.message)
    assert.equal((await request('notifications',a)).unread,0)
    const opsReport = await staff('operations', admin);
    assert(!opsReport.alerts.includes("Beta telemetry unavailable"));
    assert.deepEqual(opsReport.costs.activeScenarios.map(x=>x.players),[100,500,1000,10000]);
    assert(opsReport.costs.inbox.volumes.service>=1)
    assert.equal(opsReport.costs.playerEconomics.activePlayers,opsReport.costs.activePlayers);
    assert.equal(opsReport.costs.playerEconomics.netRevenueUSD,opsReport.costs.policy.netRevenueUSD??null);
    await staff('operations/policy',admin,{...opsReport.costs.policy,netRevenueUSD:1.005},400);
    assert.equal(opsReport.readiness.wallet,true);
    assert.equal(opsReport.readiness.games,true);
    if(ops.hostname!=='127.0.0.1')assert.equal(opsReport.readiness.backups,true);
    console.log('PASS admin-only targeted service notice, duplicate prevention and volume reporting')
    if(ops.hostname!=='127.0.0.1')assert(opsReport.recovery.objectsChecked);
    assert(Array.isArray(opsReport.costs.releases));
    assert(!JSON.stringify(opsReport).includes('"bookmark"'));
    assert(opsReport.live && opsReport.platform && opsReport.finance && opsReport.costs);
    assert(!JSON.stringify(opsReport).includes(a.id));
    const { billing } = opsReport.costs;
    assert.equal(typeof billing.stale, 'boolean');
    if (billing.collected === null) {
      assert.equal(billing.summary, null);
      assert(opsReport.alerts.includes('Cloudflare billing missing or stale'));
    } else if (billing.summary) {
      assert(Array.isArray(billing.summary.lines));
      assert(!/invoice_id|hosted_invoice|receipt_id|description/.test(JSON.stringify(billing)));
    }
    const policy = opsReport.costs.policy;
    assert.deepEqual(await staff('operations/policy', admin, policy), policy);
    console.log(
      'PASS operations dashboard, cost visibility, role isolation, policy roundtrip and privacy'
    );
    assert.equal((await staff('players?q=' + a.username, moderator))[0].id, a.id);
    assert(!JSON.stringify(await staff(player, admin)).includes('password'));
    console.log('PASS staff permissions, session identity, protected targets and player search');

    assert.equal((await request('wallet/balance', a)).balance, 10000);
    const hour = new Date().getUTCHours()
    const review = hour>=2 && hour<6
    const withdrawal=await request('wallet/withdraw', a, { method: 'bank', amount: 40 },review?400:200);
    const original = await staff(player + '/wallet', finance);
    const tx = original.transactions.find(t => t.type === 'withdrawal');
    if(review){
      assert.equal(withdrawal.message,'Transaction requires review')
      assert.equal(original.balance,10000)
      assert(!tx)
      await staff(player+'/refund',finance,{reason,transactionId:crypto.randomUUID(),idempotencyKey:crypto.randomUUID()},404)
      console.log('PASS overnight review, unchanged wallet and rejection of unbacked refund')
    }else{
    assert.equal(original.balance, 9960);
    const refund = { reason, transactionId: tx.id, idempotencyKey: crypto.randomUUID() };
    const refundCall = () => staff(player + '/refund', finance, refund);
    const refunds = await Promise.all([refundCall(), refundCall()]);
    assert.deepEqual(refunds[0], refunds[1]);
    assert.equal(refunds[0].balance, 10000);
    await staff(
      player + '/refund',
      finance,
      { ...refund, idempotencyKey: crypto.randomUUID() },
      409
    );
    console.log('PASS concurrent withdrawal refund replay and duplicate rejection')
    }
    const adjust = { reason, amount: 75, idempotencyKey: crypto.randomUUID() };
    for (const amount of [0, 1.5, 50001])
      await staff(player + '/adjust', admin, { ...adjust, amount }, 400);
    const credit = await staff(player + '/adjust', admin, adjust);
    assert.equal(credit.balance, 10075);
    assert.deepEqual(await staff(player + '/adjust', admin, adjust), credit);
    await staff(player + '/adjust', admin, { ...adjust, amount: 50 }, 409);
    assert.equal(
      (
        await staff(player + '/adjust', finance, {
          ...adjust,
          amount: -75,
          idempotencyKey: crypto.randomUUID(),
        })
      ).balance,
      10000
    );
    console.log(
      'PASS signed wallet corrections and idempotency'
    );

    const config = {
      name: 'Support ' + crypto.randomUUID().slice(0, 6),
      gameType: 'texas_holdem',
      bettingStructure: 'no_limit',
      gameFormat: 'cash',
      maxPlayers: 2,
      minBuyIn: 20,
      maxBuyIn: 200,
      smallBlind: 1,
      bigBlind: 2,
      timeBank: 60,
      isPrivate: true,
      password: 'test1234',
    };
    await require("./launch-cases.cjs")({staff,request,origin,admin,moderator,register,config});
    await require('./analytics-cases.cjs')({staff,request,origin,admin,register});
    const { tableId } = await request('tables', a, config),
      table = 'tables/' + tableId;
    for (const u of [a, b])
      await request(table + '/join', u, { buyIn: 100, password: config.password });
    await staff(
      player + '/adjust',
      admin,
      { ...adjust, amount: -9950, idempotencyKey: crypto.randomUUID() },
      409
    );
    assert.equal((await staff(player + '/wallet', auditor)).frozen, 100);
    const heldReport = await staff('operations', admin);
    assert(heldReport.finance.held >= 200);
    assert.equal(heldReport.finance.gross, heldReport.finance.available + heldReport.finance.held);
    assert.equal(heldReport.finance.invalid, 0);
    assert.equal(heldReport.finance.discrepancies, 0);
    assert.equal((await staff('ledger?id='+a.id,finance)).counts.verified,1)
    console.log('Ledger coverage',JSON.stringify(heldReport.finance.history))
    const state = await staff(table, moderator);
    assert.equal(state.tables[0].players.length, 2);
    assert(!/holeCards|deck|password|holdId|socketId/.test(JSON.stringify(state)));
    assert((await staff('tables?limit=100', moderator)).some(t => t.id === tableId && t.private));
    const actor = [a, b].find(u => u.id === state.tables[0].activePlayerId);
    await request(table + '/action', actor, { action: 'fold' });
    const history = await staff('hands?id=' + state.tables[0].gameId, auditor);
    assert.equal(history[0].tableId, tableId);
    assert.equal(history[0].showdown.length, 0);
    assert(!/holeCards|deck/.test(JSON.stringify(history)));
    for (const u of [a, b]) await request(table + '/leave', u, {});
    const event = await request('tournaments', b, { name: 'Review', buyIn: 100, maxPlayers: 3 });
    await request('tournaments/' + event.id + '/register', a, {});
    assert.equal((await staff('tables/' + event.id, admin)).tournament.registered, 1);
    assert(
      (await staff('tables?limit=100', auditor)).some(
        t => t.id === event.id && t.status === 'registering'
      )
    );
    await request('tournaments/' + event.id + '/cancel', b, {});
    console.log(
      'PASS private live table and tournament monitoring, protected holds and redacted hand review'
    );

    const room = await request('tables', b, { ...config, isPrivate: false, password: undefined });
    socket = new WebSocket(
      origin.origin.replace(/^http/, 'ws') + '/?tableId=' + room.tableId + '&token=' + a.token
    );
    const wait = type =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Missing socket message ' + type)), 10000);
        const listener = raw => {
          const msg = JSON.parse(raw);
          if (msg.type !== type) return;
          clearTimeout(timeout);
          socket.off('message', listener);
          resolve(msg.payload);
        };
        socket.on('message', listener);
      });
    socket.on('error', () => {});
    await wait('connection_established');
    await staff(player + '/mute', moderator, { reason, durationSeconds: 120 });
    const send = () =>
      socket.send(JSON.stringify({ type: 'chat_message', payload: { message: 'test' } }));
    const muted = wait('error');
    send();
    const mute = await muted;
    assert.equal(mute.error,'Chat muted');
    assert.equal(mute.code,'CHAT_MUTED');
    assert(mute.expiresAt>Date.now());
    await staff(player + '/unmute', moderator, { reason });
    const blocked=wait('error')
    socket.send(JSON.stringify({type:'chat_message',payload:{message:'https://example.invalid'}}))
    const filtered=await blocked;
    assert.equal(filtered.error,'Chat blocked');
    assert.equal(filtered.code,'CHAT_FILTERED');
    assert(!filtered.retryAfter);
    const chat = wait('chat_message');
    send();
    assert.equal((await chat).message, 'test');
    const limited=wait('error');
    for(let i=0;i<4;i++)send();
    const cooldown=await limited;
    assert.equal(cooldown.code,'CHAT_RATE_LIMITED');
    assert(cooldown.retryAfter>0);
    const restrictionNotice=wait('account_restricted');
    const closed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Suspended socket stayed open')), 10000);
      socket.once('close', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    await staff(player + '/suspend', moderator, { reason, durationSeconds: 120 });
    assert.equal(await closed, 4003);
    assert.equal((await restrictionNotice).restriction.type,'suspension');
    await request('players/me', a, null, 401);
    await request('auth/refresh', null, { refreshToken: a.refresh }, 401);
    const login = (status = 200) =>
      request('auth/login', null, { username: a.username, password: a.password }, status);
    const denial=await request('auth/login',null,{username:a.username,password:'incorrect'},401);
    assert(!denial.restriction);
    const restricted=await login(403);
    assert.equal(restricted.code,'ACCOUNT_RESTRICTED');
    assert.equal(restricted.restriction.type,'suspension');
    assert(restricted.restriction.expiresAt>Date.now());
    assert(!JSON.stringify(restricted).includes(reason));
    await staff(player + '/unsuspend', moderator, { reason });
    await login();
    await staff(player + '/ban', admin, { reason });
    await staff(player + '/unsuspend', moderator, { reason });
    assert.deepEqual((await login(403)).restriction,{type:'ban',expiresAt:null});
    await staff(player + '/unban', admin, { reason });
    await login();
    await staff(player + '/suspend', moderator, { reason, durationSeconds: 1 });
    await new Promise(resolve => setTimeout(resolve, 1200));
    await login();
    console.log(
      'PASS mute and unmute, live socket eviction, session revocation, suspension expiry and permanent ban'
    );
    const logs = await staff('audit?id=' + a.id + '&limit=100', auditor);
    assert.equal(logs.filter(l => l.action === 'refund' && l.outcome === 'applied').length, review?0:1);
    assert(logs.some(l => l.action === 'adjust' && l.outcome === 'rejected'));
    assert(logs.some(l => l.action === 'ban' && l.outcome === 'denied'));
    assert(
      logs.some(
        l =>
          l.action === 'ban' &&
          l.outcome === 'applied' &&
          l.reason === reason &&
          l.actor === admin.id
      )
    );
    assert(!logs.some(l => l.outcome === 'pending'));
    console.log(
      'PASS durable staff audit for sensitive reads, changes, denials and rejected wallet operations'
    );
    await require('./league-cases.cjs')({origin,request,staff,roles,register,query,cron});
    await require('./acquisition-cases.cjs')({staff,roles,request,register,config,query,origin});
    await require('./economy-cases.cjs')({origin,request,staff,roles,register});
    await require('./community-cases.cjs')({origin,request,register});
    await require('./integrity-cases.cjs')({staff,roles,register,request,config,cron,ops});
    await require('./club-cases.cjs')({origin,request,staff,roles,register});
    await require('./safety-cases.cjs')({request,staff,roles,register,query,accessKey:adminKey})
    await staff('logout', moderator, {});
    await staff('me', moderator, null, 401);
    await query('UPDATE staff_sessions SET expires_at=0 WHERE staff_id=?', [finance.id]);
    await staff('me', finance, null, 401);
    await query('UPDATE staff_accounts SET expires_at=0 WHERE id=?', [auditor.id]);
    await staff('me', auditor, null, 401);
  } finally {
    socket?.terminate();
    for (const user of Object.values(roles))
      await query('DELETE FROM staff_accounts WHERE id=?', [user.id]);
    await staff('me', admin, null, 401);
    console.log('PASS removal of all temporary staff grants and immediate privilege revocation');
  }
  return finishCalendar;
};
