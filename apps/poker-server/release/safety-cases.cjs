const assert = require('node:assert/strict');
const { createHmac, createHash, randomBytes } = require('node:crypto');
function authenticator(secret, step) {
  const bits = Array.from(secret, c =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')
  ).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(n => parseInt(n, 2)));
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(step, 4);
  const mac = createHmac('sha1', key).update(msg).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
module.exports = async function safety({ request, staff, roles, register, query, accessKey }) {
  const { admin, moderator, finance, auditor } = roles;
  const user = await register(),
    other = await register();
  const { id } = await request('cases', user, {
    kind: 'report',
    target: other.id,
    subject: 'Player report',
    message: 'Please review',
  });
  assert.equal((await request('account/notifications',user,{support:true,tournaments:true},409)).code,'EMAIL_VERIFICATION_REQUIRED')
  assert.equal((await request('account/recovery-key',user,{password:'wrong'},403)).code,'PASSWORD_REQUIRED')
  const route = 'cases/' + id;
  assert.equal((await request(route,user)).targetUsername,other.username);
  await request(route, other, null, 404);
  await request(route, other, { revision: 1, action: 'reply', message: 'Hello' }, 404);
  await request(route, user, { revision: 1, action: 'note', message: 'hidden' }, 403);
  await staff(route, finance, null, 403);
  const racing = await Promise.all([
    staff(route, moderator, { revision: 1, action: 'claim' }),
    staff('cases?id=' + user.id, admin),
  ]);
  assert.equal(racing[0].revision, 2);
  await staff(route, moderator, { revision: 1, action: 'claim' }, 409);
  await staff(route, moderator, { revision: 2, action: 'note', message: 'Confidential evidence' });
  await staff(route, moderator, { revision: 3, action: 'reply', message: 'Looking into it' });
  const inbox=await request('notifications',user)
  assert.equal(inbox.items.filter(x=>x.kind==='support').length,1)
  assert(!JSON.stringify(inbox).includes('Confidential evidence'))
  await request(route, user, { revision: 4, action: 'reply', message: 'Thank you' });
  await staff(route, moderator, { revision: 5, action: 'resolve', message: 'Reviewed' });
  const view = await request(route, user);
  assert.equal(view.target,other.id);
  assert.equal(view.state, 'resolved');
  assert.equal(view.events.length, 4);
  assert(
    !JSON.stringify(view).includes('Confidential evidence') &&
      !JSON.stringify(view).includes(moderator.id)
  );
  await request(route, user, { revision: 6, action: 'reopen', message: 'More information' });
  assert.equal((await staff(route, admin)).events.length, 7);
  const internal = await staff('cases', admin, {
    kind: 'investigation',
    target: user.id,
    subject: 'Internal',
    message: 'Private investigation',
  });
  await request('cases/' + internal.id, user, null, 404);
  assert.equal((await request('cases', user)).length, 1);
  const ticket={kind:'support',subject:'Pagination',message:'Testing support'};
  for(let i=1;i<10;i++) await request('cases',user,ticket);
  assert.equal((await request('cases',user,ticket,429)).code,'DAILY_CASE_LIMIT');
  const first=await request('cases?limit=5',user),last=await request('cases?limit=5&offset=5',user);
  assert.equal(first.pagination.nextOffset,5);
  assert.equal(last.pagination.nextOffset,null);
  assert.equal(last.pagination.hasMore,false);
  assert.equal(new Set([...first.data,...last.data].map(c=>c.id)).size,10);
  await staff('integrity', finance, null, 403);
  assert(Array.isArray(await staff('integrity', auditor)));
  await staff('ledger', moderator, null, 403);
  const ledger = await staff('ledger', finance);
  assert(Number.isInteger(ledger.counts.anomalies));
  console.log(
    'PASS case ownership, revision conflicts, assignment, private notes, investigations, role boundaries, ledger audit'
  );
  const player = 'players/' + other.id;
  const reason = 'Staging escalation';
  assert.equal((await staff(player + '/escalate', moderator, { reason })).seconds, 600);
  await staff(player + '/escalate', moderator, { reason }, 409);
  await staff(player + '/unmute', moderator, { reason });
  assert((await staff(player, moderator)).history.some(r => r.status === 'REVOKED'));
  await staff(player + '/suspend', admin, { reason, durationSeconds: 120 });
  const appeal = await request('account/appeal', null, {
    username: other.username+'@example.invalid',
    password: other.password,
    subject: 'Review requested',
    message: 'Please reconsider',
  });
  assert.equal((await staff('cases/' + appeal.id, moderator)).kind, 'appeal');
  const proof = { username: other.username, password: other.password, id: appeal.id };
  assert.equal((await request('account/appeal', null, proof)).revision, 1);
  await request('account/appeal', null, {
    ...proof,
    revision: 1,
    message: 'Additional information',
  });
  await request('account/appeal', null, { ...proof, id }, 404);
  await request('account/appeal', null, { ...proof, password: 'incorrect' }, 401);
  await request('account/sessions', other, null, 401);
  await staff(player + '/unsuspend', admin, { reason });
  console.log('PASS escalation, history, restricted appeal without session or play access');
  const login = await request('auth/login', null, {
    username: user.username,
    password: user.password,
  });
  const second = { token: login.tokens.accessToken };
  const sessions = await request('account/sessions', user);
  assert(sessions.sessions.every(s=>s.device==='Mobile' && s.browser==='Safari'));
  assert.equal(sessions.emailRestricted,sessions.emailAvailable);
  assert(sessions.sessions.length === 2 && sessions.sessions.filter(s => s.current).length === 1);
  assert.equal((await request('account/revoke', user, { sessionId: 'others' })).revoked, 1);
  await request('account/sessions', second, null, 401);
  await request('auth/refresh', null, { refreshToken: login.tokens.refreshToken }, 401);
  await request('account/recovery-key', user, { password: 'wrong' }, 403);
  const { recoveryKey } = await request('account/recovery-key', user, { password: user.password });
  const password = crypto.randomUUID() + 'Aa9!';
  assert.equal((await request('account/reset',null,{code:'xyz',password},400)).code,'INVALID_CODE_FORMAT');
  for(const weak of ['abcdef','SafeGuy8-','Password9!','a'.repeat(126)+'A2!']){
    assert.equal((await request('account/reset',null,{code:recoveryKey,password:weak},400)).code,'PASSWORD_POLICY');
    const attempt={username:'test'+crypto.randomUUID().slice(0,8),email:'weak@example.invalid',password:weak};
    assert.equal((await request('auth/register',null,attempt,400)).code,'PASSWORD_POLICY');
  }
  await request('account/reset', null, { code: recoveryKey, password });
  assert.equal((await request('account/reset', null, { code: recoveryKey, password }, 400)).code,'INVALID_OR_EXPIRED_CODE');
  await request('account/sessions', user, null, 401);
  await request('auth/refresh', null, { refreshToken: user.refresh }, 401);
  const fresh = {
    token: (await request('auth/login', null, { username: user.username, password })).tokens
      .accessToken,
  };
  const seed = async purpose => {
    const token = randomBytes(24).toString('hex');
    await query('INSERT INTO security_codes VALUES(?,?,?,?,?)', [
      user.id,
      purpose,
      user.username + '@example.invalid',
      createHash('sha256').update(token).digest('hex'),
      Date.now() + 60000,
    ]);
    return token;
  };
  if (!sessions.emailAvailable) await request('account/verify', fresh, { password }, 503);
  const prefs = { support: true, tournaments: false };
  await request('account/notifications', null, null, 401);
  await request('account/notifications', fresh, prefs, 409);
  const code = await seed('verify');
  await request('account/confirm', fresh, { code });
  await request('account/confirm', fresh, { code }, 400);
  assert((await request('account/sessions', fresh)).emailVerified);
  assert.deepEqual(await request('account/notifications', fresh), {
    support: false,
    tournaments: false,
  });
  assert.equal((await request('account/notifications', fresh, { support: true }, 400)).field,'tournaments');
  assert.deepEqual(await request('account/notifications', fresh, prefs), prefs);
  assert.deepEqual(await request('account/notifications', fresh), prefs);
  const mailKey = await seed('reset');
  await request('account/reset', null, { code: mailKey, password: user.password });
  await request('account/sessions', fresh, null, 401);
  console.log(
    'PASS one-time recovery, seeded verification and reset codes, replay rejection, access and refresh revocation'
  );
  const credentials = { username: admin.username, accessKey };
  const { secret } = await staff('mfa', admin, { accessKey });
  if (Date.now() % 30000 > 24500) await new Promise(r => setTimeout(r, 5800));
  const time = Math.floor(Date.now() / 30000);
  const old = authenticator(secret, time - 1);
  await staff('mfa', admin, { accessKey, code: old });
  await staff('me', admin, null, 401);
  await staff('login', admin, credentials, 401);
  const otp = authenticator(secret, Math.floor(Date.now() / 30000));
  await staff('login', admin, { ...credentials, code: otp });
  await staff('login', {}, { ...credentials, code: otp }, 401);
  assert((await staff('mfa', admin)).enabled);
  console.log(
    'PASS authenticator enrollment, session eviction, MFA required, one-time code replay rejected'
  );
};
