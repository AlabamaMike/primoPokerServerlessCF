const { DatabaseSync } = require('node:sqlite');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { signupAttribution, mailboxKey } = require('../acquisition');
const { activityQuery, initializeActivity } = require('../poker-activity');

test('registration decisions recheck sponsor, schedule, quota and mailbox aliases inside the signup batch', async () => {
  const sql = new DatabaseSync(':memory:');
  try {
    sql.exec(`CREATE TABLE players(id TEXT PRIMARY KEY,email TEXT);
    CREATE TABLE player_security(player,verified_email);
    CREATE TABLE account_restrictions(player_id,type,status,expires_at);
    INSERT INTO players VALUES('owner','first.last@gmail.com'),('new','guest@test.invalid');
    INSERT INTO player_security SELECT id,email FROM players;`);
    sql.exec(
      readFileSync(
        resolve(__dirname, '../../../../apps/poker-server/migrations/0027_acquisition.sql'),
        'utf8'
      )
    );
    sql.exec("INSERT INTO promo_campaigns VALUES('TEST','test',100,200,5,10,2,1,0,1,100,'audit')");
    const db = {
      prepare: q => ({
        bind: (...args) => ({
          first: () => sql.prepare(q).get(...args),
          run: () => sql.prepare(q).run(...args),
        }),
      }),
    };
    const referralCode = 'abcdef01234567890123',
      email = 'guest@test.invalid';
    sql
      .prepare("INSERT INTO referral_codes VALUES('owner',?,?,1)")
      .run(referralCode, await mailboxKey('first.last@gmail.com'));
    const none = await signupAttribution(db, { email });
    expect(none.values(100)).toEqual([]);
    expect(none.write('new', 100)).toEqual([]);
    for (const bad of [
      { referralCode: '' },
      { referralCode: '0'.repeat(20) },
      { referralCode: 2 },
      { campaignCode: 0 },
      { campaignCode: ' ' },
      { campaignCode: '!' },
      { referralCode, email: 'f.irstlast+extra@googlemail.com' },
    ])
      expect(await signupAttribution(db, { email, ...bad })).toEqual({invalid:true, field:'campaignCode' in bad ? 'campaignCode' : 'referralCode'});
    const ref = await signupAttribution(db, {
      email,
      referralCode: referralCode.toUpperCase(),
      campaignCode: ' test ',
    });
    const decide = (input, when) =>
      sql
        .prepare('SELECT CASE ' + input.gate + " ELSE 'OK' END decision")
        .get(...input.values(when)).decision;
    expect(decide(ref, 99)).toBe('CAMPAIGN_INVALID');
    expect(decide(ref, 200)).toBe('CAMPAIGN_INVALID');
    expect(decide(ref, 100)).toBe('OK');
    expect(ref.write('absent', 100)[0].run().changes).toBe(0);
    expect(ref.write('new', 100)[0].run().changes).toBe(1);
    expect(sql.prepare('SELECT sponsor,campaign FROM acquisitions').get()).toEqual({
      sponsor: 'owner',
      campaign: 'TEST',
    });
    sql.exec(
      "INSERT INTO promo_awards VALUES('new','hash','TEST','owner',5,10,110,NULL,NULL,NULL)"
    );
    expect(decide(ref, 150)).toBe('ATTRIBUTION_INVALID');
    expect(decide(await signupAttribution(db, { email, campaignCode: 'TEST' }), 150)).toBe('OK');
    const plain = await signupAttribution(db, { email, referralCode });
    expect(decide(plain, 150)).toBe('OK');
    sql.exec("INSERT INTO account_restrictions VALUES('owner','BAN','ACTIVE',NULL)");
    expect(decide(plain, 150)).toBe('REFERRAL_INVALID');
    sql.exec(
      "DELETE FROM account_restrictions;UPDATE players SET email='changed@test.invalid' WHERE id='owner'"
    );
    expect(decide(plain, 150)).toBe('REFERRAL_INVALID');
    expect(await signupAttribution(db, { email, referralCode })).toEqual({invalid:true,field:'referralCode'});
  } finally {
    sql.close();
  }
});

test('qualification excludes pre-enrollment, private, sponsored, incomplete and forced hands and limits reads', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const sql = {
      exec(q, ...args) {
        const rows = db.prepare(q).all(...args);
        return Object.assign(rows, { toArray: () => rows });
      },
    };
    initializeActivity(sql);
    let n = 0;
    const insert = (options = {}, time = 100) => {
      const game = 'hand' + ++n;
      const hand = {
        publicCash: true,
        format: 'cash',
        players: [{ id: 'new' }, { id: 'other' }],
        actions: [
          { playerId: 'new', chips: 2 },
          { playerId: 'other', chips: 2 },
        ],
        ...options,
      };
      db.prepare('INSERT INTO hands VALUES(?,?,?)').run(game, time, JSON.stringify(hand));
      db.prepare('INSERT INTO dealt VALUES(?,?,?)').run('new', game, time);
    };
    const read = () =>
      activityQuery(
        sql,
        '/qualification',
        new Request('https://internal/qualification', {
          method: 'POST',
          body: JSON.stringify({ player: 'new', joined: 100, sponsor: 'owner' }),
        })
      );
    insert({}, 99);
    for (const opts of [
      { format: 'tournament' },
      { clubId: 'club' },
      { truncated: true },
      { publicCash: false },
      { players: [{ id: 'new' }, { id: 'owner' }] },
      { actions: [{ playerId: 'new', automatic: true, chips: 1 }] },
      {
        actions: [
          { playerId: 'new', chips: 2 },
          { playerId: 'other', chips: 0 },
        ],
      },
      {
        actions: [
          { playerId: 'new', chips: 2 },
          { playerId: 'other', automatic: true, chips: 2 },
        ],
      },
    ])
      insert(opts);
    expect(await (await read()).json()).toEqual({ hands: 0, opponents: 0 });
    for (let i = 0; i < 5; i++) insert();
    expect(await (await read()).json()).toEqual({ hands: 5, opponents: 1 });
    insert(
      {
        players: [{ id: 'new' }, { id: 'third' }],
        actions: [
          { playerId: 'new', chips: 3 },
          { playerId: 'third', chips: 3 },
        ],
      },
      101
    );
    expect(await (await read()).json()).toEqual({ hands: 5, opponents: 2 });
    for (let i = 3; i < 30; i++) expect((await read()).status).toBe(200);
    expect((await read()).status).toBe(429);
  } finally {
    db.close();
  }
});
