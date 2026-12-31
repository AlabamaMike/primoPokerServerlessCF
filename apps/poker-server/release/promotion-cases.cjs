const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readFileSync } = require('node:fs');
module.exports = function (
  test,
  { mailboxKey, signupAttribution, referrals, retryPromotions, initialLaunch, compareLedger }
) {
  test('signup rejects aliases of the sponsor and unrecognized campaigns without creating an account', async () => {
    const key = await mailboxKey('first.last+extra@GoogleMail.com');
    assert.equal(key, await mailboxKey('FirstLast@gmail.com'));
    assert.notEqual(
      await mailboxKey('first.last@example.invalid'),
      await mailboxKey('firstlast@example.invalid')
    );
    const db = {
      prepare: () => ({
        bind: () => ({ first: () => ({ owner: 'a', email: 'FirstLast@gmail.com', mailbox: key }) }),
      }),
    };
    const body = { email: 'first.last+test@gmail.com', referralCode: 'a'.repeat(20) };
    assert.equal((await signupAttribution(db, body)).field, 'referralCode');
    assert.equal((await signupAttribution(db, { email: body.email, campaignCode: '!' })).field, 'campaignCode');
    assert.equal((await signupAttribution(db, { email: body.email })).gate, '');
  });
  test('a concurrent posting is pending and ledger differences are visible', () => {
    const t = { welcome: 100, bonus: 50, count: 1 };
    assert.equal(compareLedger(t, t, 0), 'matched');
    assert.equal(compareLedger(t, t, 1), 'pending');
    for (const k of Object.keys(t)) assert.equal(compareLedger(t, { ...t, [k]: 0 }, 0), 'mismatch');
  });
  function setup(t) {
    const sql = new DatabaseSync(':memory:');
    t.after(() => sql.close());
    sql.exec(`CREATE TABLE players(id TEXT PRIMARY KEY,email TEXT);
    CREATE TABLE account_restrictions(player_id,type,status,expires_at);
    CREATE TABLE player_security(player TEXT PRIMARY KEY,verified_email TEXT);
    CREATE TABLE launch_revisions(policy,revision);
    CREATE TABLE launch_invites(id,cohort);
    CREATE TABLE launch_redemptions(player,invite);`);
    sql.exec(
      readFileSync(
        require('node:path').join(__dirname, '../migrations/0027_acquisition.sql'),
        'utf8'
      )
    );
    const DB = {
      prepare(q) {
        const stmt = sql.prepare(q);
        const bound = (...params) => ({
          first: async field => {
            const row = stmt.get(...params);
            return field ? row?.[field] : row;
          },
          run: async () => ({ meta: stmt.run(...params) }),
          all: async () => ({ results: stmt.all(...params) }),
        });
        return { ...bound(), bind: bound };
      },
    };
    sql
      .prepare("INSERT INTO promo_campaigns VALUES('CODE','Offer',1,?,100,50,2,1,0,1,1,'audit')")
      .run(Date.now() + 60000);
    const player = async (id, sponsor = null, email = id + '@example.invalid') => {
      const key = await mailboxKey(email);
      sql.prepare('INSERT INTO players VALUES(?,?)').run(id, email);
      sql.prepare('INSERT INTO player_security VALUES(?,?)').run(id, email);
      if (id === 'host')
        sql.prepare('INSERT INTO referral_codes VALUES(?,?,?,1)').run(id, 'a'.repeat(20), key);
      else sql.prepare("INSERT INTO acquisitions VALUES(?,?,'CODE',?,1)").run(id, sponsor, key);
    };
    const posted = [];
    const env = {
      DB,
      WALLET_HMAC_SECRET: 'test',
      WALLET_DO: {
        idFromName: x => x,
        get: () => ({
          fetch: async req => {
            posted.push(await req.json());
            return Response.json({
              data: {
                paid: 100,
                welcomeTx: crypto.randomUUID(),
                bonusTx: posted.at(-1).bonus ? crypto.randomUUID() : null,
              },
            });
          },
        }),
      },
      LOBBY_COORDINATOR: {
        idFromName: x => x,
        get: () => ({ fetch: async () => Response.json({ hands: 5, opponents: 2 }) }),
      },
    };
    const claim = id =>
      referrals(
        new Request('https://test/api/referrals/claim', { method: 'POST', body: '{}' }),
        env,
        id,
        'referrals/claim'
      );
    return { sql, player, env, claim, posted };
  }
  test('reservation enforces per-inviter quotas, normalized recipient uniqueness and campaign capacity', async t => {
    const { player, claim, posted } = setup(t);
    await player('host');
    await player('a', 'host');
    await player('b', 'host');
    await player('alias', null, 'a+bonus@example.invalid');
    await player('c');
    await player('d');
    const first = await (await claim('a')).json();
    assert.equal(first.data.amount, 100);
    assert.equal((await claim('b')).status, 409);
    assert.equal((await claim('alias')).status, 409);
    assert.equal((await claim('c')).status, 200);
    assert.equal((await claim('d')).status, 409);
    assert.deepEqual(await (await claim('a')).json(), first);
    assert.deepEqual(
      posted.map(p => p.bonus),
      [50, 0]
    );
  });
  test('freeze and bans block new exposure, retry recovers an already reserved payment', async t => {
    const { sql, env, claim, player, posted } = setup(t);
    await player('host');
    await player('a', 'host');
    sql.exec("INSERT INTO account_restrictions VALUES('host','BAN','ACTIVE',NULL)");
    assert.equal((await claim('a')).status, 409);
    sql.exec('DELETE FROM account_restrictions');
    const get = env.WALLET_DO.get;
    env.WALLET_DO.get = () => ({ fetch: async () => new Response(null, { status: 503 }) });
    assert.equal((await claim('a')).status, 503);
    env.WALLET_DO.get = get;
    sql
      .prepare('INSERT INTO launch_revisions VALUES(?,1)')
      .run(JSON.stringify({ ...initialLaunch, financialFreeze: true }));
    assert.equal((await claim('a')).status, 503);
    await retryPromotions(env);
    assert.equal(posted.length, 0);
    sql.exec('DELETE FROM launch_revisions');
    await retryPromotions(env);
    await retryPromotions(env);
    assert.equal((await claim('a')).status, 200);
    assert.equal(posted.length, 1);
  });
};
