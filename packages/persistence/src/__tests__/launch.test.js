const { DatabaseSync } = require('node:sqlite');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const {
  initialLaunch,
  readLaunch,
  launchStatus,
  launchError,
  launchDigest,
  admitSeat,
} = require('../launch');

function database() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE players(id TEXT PRIMARY KEY,created_at TEXT)');
  sql.exec(
    readFileSync(
      resolve(__dirname, '../../../../apps/poker-server/migrations/0023_launch_controls.sql'),
      'utf8'
    )
  );
  const policy = {
    ...initialLaunch,
    concurrentPlayers: 1,
    features: { ...initialLaunch.features, chat: false },
    cohorts: { beta: ['chat'] },
  };
  return {
    sql,
    db: {
      prepare: query => ({
        bind: (...args) => ({
          first: () => sql.prepare(query).get(...args),
          run: () => ({ meta: sql.prepare(query).run(...args) }),
        }),
      }),
    },
    set: () =>
      sql
        .prepare("INSERT INTO launch_revisions VALUES(1,?,'staff','testing',123)")
        .run(JSON.stringify(policy)),
  };
}

test('defaults are open and invitation grants stay private', async () => {
  const { sql, db, set } = database();
  expect((await readLaunch(db)).policy).toEqual(initialLaunch);
  expect((await readLaunch()).status.registration).toBe('open');
  set();
  const digest = await launchDigest('abc');
  expect(digest).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  sql.prepare("INSERT INTO launch_invites VALUES('id',?,'beta',1,100,1,NULL)").run(digest);
  sql.exec("INSERT INTO players VALUES('p',''); INSERT INTO launch_redemptions VALUES('p','id',1)");
  const publicStatus = (await readLaunch(db)).status;
  expect(launchError(publicStatus, 'chat').code).toBe('FEATURE_DISABLED');
  expect(launchError(publicStatus)).toBeUndefined();
  const personal = (await readLaunch(db, 'p')).status;
  expect(launchError(personal, 'chat')).toBeUndefined();
  expect(JSON.stringify(personal)).not.toContain('beta');
  expect(launchStatus(initialLaunch, 0, 'constructor').features.chat).toBe(true);
  sql.close();
});
test('maintenance uses half-open intervals and financial freeze overrides cohorts', () => {
  const policy = {
    ...initialLaunch,
    financialFreeze: true,
    maintenance: { start: 3000, end: 4000, message: 'Offline' },
  };
  const at = n => launchStatus(policy, 2, undefined, n);
  expect(at(1500).maintenance.secondsUntilStart).toBe(2);
  expect(at(2999).maintenance.active).toBe(false);
  expect(launchError(at(3000), 'chat', true).code).toBe('MAINTENANCE');
  expect(at(3999).maintenance.secondsUntilEnd).toBe(1);
  expect(at(4000).maintenance).toBeNull();
  expect(launchError(at(4000), 'deposits', true).code).toBe('FINANCIAL_FREEZE');
  expect(launchError(at(4000), 'chat')).toBeUndefined();
});
test('capacity follows distinct held players and admits journal retries', async () => {
  const { db, sql, set } = database();
  expect(await admitSeat(db, 'one', 'p', 'table')).toBe(true);
  set();
  expect(await admitSeat(db, 'one', 'p', 'table')).toBe(true);
  expect(await admitSeat(db, 'two', 'p', 'second')).toBe(true);
  sql.exec("DELETE FROM launch_seats WHERE hold='one'");
  expect(await admitSeat(db, 'three', 'q', 'table')).toBe(false);
  sql.exec("DELETE FROM launch_seats WHERE hold='two'");
  expect(await admitSeat(db, 'three', 'q', 'table')).toBe(true);
  sql.close();
});
