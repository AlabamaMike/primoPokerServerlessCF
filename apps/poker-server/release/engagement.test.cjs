const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const code = buildSync({
  stdin: {
    contents: "export * from '../src/engagement';export * from '../src/engagement-store';",
    resolveDir: __dirname,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  write: false,
  format: 'cjs',
  alias: { zod: require.resolve('zod/v3') },
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'require', code)(mod, require);
const { DAY, monday, period, board, daysFor, weeklyRecaps, permit, initializeEngagement } =
  mod.exports;
const start = Date.UTC(2026, 11, 28),
  mon = start / DAY;
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE players(id TEXT PRIMARY KEY);
 CREATE TABLE account_restrictions(player_id,type,status,expires_at);
 CREATE TABLE inbox_settings(player TEXT PRIMARY KEY,settings);
 CREATE TABLE player_inbox(player,kind,event,detail,created,UNIQUE(player,kind,event));
 CREATE TABLE dealt(player,game,played INTEGER,PRIMARY KEY(player,game));`);
  db.exec(fs.readFileSync('../migrations/0025_engagement.sql', 'utf8'));
  const sql = {
    exec(q, ...params) {
      const rows = db.prepare(q).all(...params);
      return { toArray: () => rows, rowsWritten: db.prepare('SELECT changes() n').get().n };
    },
  };
  initializeEngagement(sql);
  const DB = {
    prepare(q) {
      return {
        bind(...params) {
          const run = () => {
            const stm = db.prepare(q);
            const args = q.includes('?1')
              ? [Object.fromEntries(params.map((p, i) => ['?' + (i + 1), p]))]
              : params;
            return {
              results: stm.all(...args),
              meta: { changes: db.prepare('SELECT changes() n').get().n },
            };
          };
          return { all: run };
        },
      };
    },
    batch: async stmts => {
      db.exec('BEGIN');
      try {
        const result = stmts.map(s => s.all());
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const pushes = [];
  let hook;
  const env = {
    DB,
    LOBBY_COORDINATOR: {
      idFromName: n => n,
      get: () => ({
        async fetch(url, opt) {
          const { players, now, scheduled } = JSON.parse(opt.body);
          if (url.endsWith('/inbox/push')) {
            pushes.push(...players);
            return new Response('ok');
          }
          assert.equal(scheduled, true);
          if (hook) hook();
          const day = monday(Math.floor(now / DAY));
          return Response.json(players.map(p => daysFor(sql, p, day - 7, day * DAY)));
        },
      }),
    },
  };
  function add(p, hands = true) {
    db.prepare('INSERT INTO players VALUES(?)').run(p);
    db.prepare('INSERT INTO engagement_preferences VALUES(?,NULL,?)').run(p, start);
    if (hands) db.prepare('INSERT INTO dealt VALUES(?,?,?)').run(p, 'game', start - 1);
  }
  return {
    db,
    sql,
    env,
    add,
    pushes,
    interleave: f => {
      hook = f;
    },
  };
}
test('UTC boundaries, rolling streak, inactive gap and current week goal across New Year', () => {
  const { db, sql } = setup();
  const now = start + 4 * DAY;
  for (const [i, time] of [
    start - 7 * DAY - 1,
    start - 7 * DAY,
    start - 1,
    start,
    start + 1,
    now - DAY,
    now + 1,
  ].entries())
    db.prepare('INSERT INTO dealt VALUES(?,?,?)').run('a', String(i), time);
  db.prepare("INSERT INTO dealt VALUES('other','private',?)").run(now);
  const days = daysFor(sql, 'a', mon - 7, now + 1);
  const s = board(days, now, 3);
  assert.deepEqual(s.currentWeek, {
    startsAt: start,
    endsAt: start + 7 * DAY,
    hands: 3,
    activeDays: 2,
  });
  assert.equal(s.previousWeek.activeDays, 2);
  assert.deepEqual(s.streak, { currentDays: 1, bestDays: 2 });
  assert.deepEqual(s.goal, { days: 3, remaining: 1, met: false });
  assert.equal(s.calendar.at(-1).hands, 0);
  assert.equal(s.suggestion, 'view_goal');
  assert.equal(board(days, now, 2).suggestion, 'review_challenges');
  assert.equal(board(days, now + 7 * DAY, null).suggestion, 'review_history');
  assert.equal(board([], now, null).lastHandAt, null);
  const perfect = Array.from({ length: 28 }, (_, i) => ({
    day: mon - 27 + i,
    hands: 1,
    last: start,
  }));
  assert.equal(board(perfect, start, null).streak.currentDays, 28);
  assert.equal(period(perfect, mon - 7, mon).hands, 7);
});
test('one weekly recap per player and week despite overlap, opt-out race, no play, mute or ban', async () => {
  const { db, env, add, pushes, interleave } = setup();
  for (const p of ['active', 'muted', 'banned', 'cancelled', 'empty']) add(p, p !== 'empty');
  db.exec(`INSERT INTO inbox_settings VALUES ('muted','{"progression":false}');
 INSERT INTO account_restrictions VALUES('banned','BAN','ACTIVE',NULL);`);
  interleave(() =>
    db.exec("UPDATE engagement_preferences SET next_recap=NULL WHERE player='cancelled'")
  );
  await Promise.all([weeklyRecaps(env, start), weeklyRecaps(env, start)]);
  await weeklyRecaps(env, start + 1);
  assert.deepEqual(pushes, ['active']);
  const inbox = db.prepare('SELECT * FROM player_inbox').all();
  assert.equal(inbox.length, 1);
  assert.deepEqual(JSON.parse(inbox[0].detail), {
    startsAt: start - 7 * DAY,
    endsAt: start,
    hands: 1,
    activeDays: 1,
    automatic: true,
  });
  assert.equal(
    db
      .prepare('SELECT count(*) n FROM engagement_preferences WHERE next_recap=?')
      .get(start + 7 * DAY).n,
    4
  );
});
test('failed delivery rolls back the cursor for retry, overdue batches remain bounded', async () => {
  const { db, env, add, pushes } = setup();
  for (let i = 0; i < 26; i++) add('a' + i);
  db.exec(
    "CREATE TRIGGER reject_insert BEFORE INSERT ON player_inbox BEGIN SELECT raise(ABORT,'retry'); END;"
  );
  await assert.rejects(weeklyRecaps(env, start), /retry/);
  db.exec('DROP TRIGGER reject_insert');
  await weeklyRecaps(env, start);
  assert.equal(pushes.length, 25);
  await weeklyRecaps(env, start);
  assert.equal(new Set(pushes).size, 26);
  await weeklyRecaps(env, start + 21 * DAY);
  assert.equal(pushes.length, 26);
});
test('activity request budget is per player and resets at the next minute', () => {
  const { sql } = setup();
  for (let i = 0; i < 30; i++) assert(permit(sql, 'a', start + i));
  assert(!permit(sql, 'a', start + 32));
  assert(permit(sql, 'b', start + 33));
  assert(permit(sql, 'a', start + 60000));
});
