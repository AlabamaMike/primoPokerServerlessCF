const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');

module.exports = async function acquisition({
  staff,
  roles,
  request,
  register,
  config,
  query,
  origin,
}) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(origin.hostname)
  );
  const { admin, moderator, finance, auditor } = roles;
  for (const u of [moderator, finance, auditor]) {
    await staff('acquisition', u, null, 403);
    await staff('acquisition', u, {}, 403);
  }
  for (const path of ['referrals', 'referrals/code', 'referrals/claim']) {
    await request(path, null, null, 401);
    await request(path, null, null, 204, 'OPTIONS');
  }
  const verify = async u => {
    const token = randomBytes(24).toString('hex');
    await query('INSERT INTO security_codes VALUES(?,?,?,?,?)', [
      u.id,
      'verify',
      u.email ?? u.username + '@example.invalid',
      createHash('sha256').update(token).digest('hex'),
      Date.now() + 60000,
    ]);
    await request('account/confirm', u, { code: token });
  };
  const signup = async (extras, status = 200) => {
    const username = 'ref' + crypto.randomUUID().slice(0, 8);
    const body = {
      username,
      email: username + '@example.invalid',
      password: crypto.randomUUID() + 'Ab!1',
      ...extras,
    };
    const data = await request('auth/register', null, body, status);
    return status === 200
      ? { username, id: data.user.id, email: body.email, token: data.tokens.accessToken }
      : data;
  };
  const sponsor = await register();
  const issue = () => request('referrals/code', sponsor, {});
  await request('referrals/code', sponsor, {}, 403);
  await verify(sponsor);
  const [issued, again] = await Promise.all([issue(), issue()]);
  assert.deepEqual(issued, again);
  const { referralCode } = issued;
  assert.match(referralCode, /^[a-f0-9]{20}$/);
  assert.equal(
    (await signup({ referralCode, email: sponsor.username + '+alt@example.invalid' }, 400)).code,
    'ATTRIBUTION_INVALID'
  );
  assert.equal((await signup({ referralCode: 'f'.repeat(20) }, 400)).code, 'ATTRIBUTION_INVALID');
  for (const [input, field] of [
    [{ referralCode: '!' }, 'referralCode'],
    [{ campaignCode: '!' }, 'campaignCode'],
    [{ referralCode, campaignCode: 'UNKNOWN' + crypto.randomUUID().slice(0, 8) }, 'campaignCode'],
    [{ referralCode: randomBytes(10).toString('hex'), campaignCode: 'UNKNOWN' + randomBytes(4).toString('hex') }, 'referralCode'],
    [{ referralCode: '!', campaignCode: '!' }, undefined],
  ]) {
    const error = await signup(input, 400);
    assert.equal(error.code, 'ATTRIBUTION_INVALID');
    assert.equal(error.field, field);
  }
  const code = 'TEST' + crypto.randomUUID().slice(0, 8).toUpperCase();
  const create = {
    action: 'create',
    code,
    title: 'Staging welcome',
    ends: Date.now() + 3600000,
    welcome: 120,
    bonus: 30,
    capacity: 2,
    perSponsor: 1,
    reason: 'Disposable staging validation',
  };
  const write = (body, status = 200) => staff('acquisition', admin, body, status);
  const toggle = (paused, revision, status) =>
    write({ action: 'pause', paused, revision, code, reason: create.reason }, status);
  await write({ ...create, welcome: 1.5 }, 400);
  await write(create);
  await write(create, 409);
  await toggle(true, 1);
  await toggle(false, 1, 409);
  await signup({ campaignCode: code, referralCode }, 400);
  await toggle(false, 2);
  const view = u => request('referrals', u);
  const offer = (await view(sponsor)).campaigns.find(c => c.code === code);
  assert(offer);
  const params = Object.fromEntries(new URL(offer.link, origin).searchParams);
  assert.deepEqual(params, { campaignCode: code, referralCode });
  const newcomer = await signup({ ...params, referralCode: referralCode.toUpperCase() });
  const direct = await signup({ campaignCode: code.toLowerCase() });
  assert.equal((await view(direct)).enrollment.referred, false);
  const claim = (u, status = 200) => request('referrals/claim', u, {}, status);
  await request('referrals/claim', newcomer, { amount: 100000 }, 400);
  await claim(newcomer, 403);
  await verify(newcomer);
  assert.equal((await claim(newcomer, 409)).code, 'PLAY_REQUIRED');
  const [left, right] = await Promise.all([register(), register()]);
  async function play(u, other) {
    const { tableId } = await request('tables', u, {
      ...config,
      name: 'Acquisition staging',
      isPrivate: false,
      password: undefined,
    });
    const path = 'tables/' + tableId;
    try {
      for (const p of [u, other]) await request(path + '/join', p, { buyIn: 100 });
      for (const [p, action, amount] of [
        [u, 'raise', 5],
        [other, 'call'],
        [other, 'bet', 6],
        [u, 'fold'],
      ])
        await request(path + '/action', p, { action, amount });
    } finally {
      for (const p of [u, other]) await request(path + '/leave', p, {});
    }
  }
  await play(newcomer, sponsor);
  assert.equal((await view(newcomer)).enrollment.progress.hands, 0);
  for (let i = 0; i < 5; i++) await play(newcomer, i % 2 ? left : right);
  assert.deepEqual((await view(newcomer)).enrollment.progress, {
    hands: 5,
    opponents: 2,
    qualified: true,
  });
  const balance = async u => (await request('wallet/balance', u)).balance;
  const before = await Promise.all([newcomer, sponsor].map(balance));
  await toggle(true, 3);
  await claim(newcomer, 409);
  await toggle(false, 4);
  const [first, second] = await Promise.all([claim(newcomer), claim(newcomer)]);
  assert.deepEqual(first, second);
  assert.equal(first.amount, 120);
  assert(first.transactionId && first.status === 'paid');
  // Simulate losing only the D1 acknowledgement after the wallet commit.
  await query(
    'UPDATE promo_awards SET paid=NULL,welcome_tx=NULL,bonus_tx=NULL WHERE player=? AND campaign=?',
    [newcomer.id, code]
  );
  assert.deepEqual(await claim(newcomer), first);
  for (const [index, u] of [newcomer, sponsor].entries()) {
    const delta = index === 0 ? 120 : 30;
    assert.equal(await balance(u), before[index] + delta);
    const tx = (await request('wallet/transactions', u)).transactions.filter(t =>
      t.description?.includes(code)
    );
    assert.equal(tx.length, 1);
    assert.equal(tx[0].amount, delta);
    if (!index) assert.equal(tx[0].id, first.transactionId);
  }
  const own = await view(sponsor);
  assert.deepEqual(own.stats, { signups: 1, conversions: 1, earned: 30 });
  assert(!JSON.stringify(own).includes(newcomer.id));
  assert(own.campaigns.find(c => c.code === code).referralLimitReached);
  await signup(params, 400);
  await verify(direct);
  for (let i = 0; i < 5; i++) await play(direct, i % 2 ? left : right);
  const opening = await balance(direct);
  const welcome = await claim(direct);
  assert.equal(welcome.amount, 120);
  assert.equal(await balance(direct), opening + 120);
  assert.equal(await balance(sponsor), before[1] + 30);
  await signup({ campaignCode: code }, 400);
  assert(!(await view(sponsor)).campaigns.some(c => c.code === code));
  await toggle(true, 5);
  assert.deepEqual(await claim(newcomer), first);
  const report = await staff('acquisition', admin);
  for (const marker of [
    newcomer.id,
    sponsor.id,
    referralCode,
    newcomer.email,
    newcomer.username,
    first.transactionId,
  ])
    assert(!JSON.stringify(report).includes(marker));
  const row = report.campaigns.find(c => c.code === code);
  assert.equal(row.reconciliation, 'matched');
  assert.deepEqual(row.ledger, { count: 2, welcome: 240, bonus: 30 });
  assert(
    report.cohorts.some(
      c =>
        c.campaign === code && c.channel === 'referral' && c.converted === 1 && c.conversion === 1
    )
  );
  assert(
    report.cohorts.some(c => c.campaign === code && c.channel === 'campaign' && c.converted === 1)
  );
  console.log(
    'PASS campaign schedule and pause, personal links, verified signup, alias and sponsor exclusion, qualifying play'
  );
  console.log(
    'PASS concurrent promotion and lost acknowledgement, two 120-chip welcome credits and one 30-chip referral credit, private cohort conversion and reconciliation'
  );
};
