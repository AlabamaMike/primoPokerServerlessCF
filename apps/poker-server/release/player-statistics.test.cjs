const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const { resolve } = require('node:path');
const bundle = buildSync({
  stdin: {
    contents: `
 export * from './player-statistics'
 export * from './player-statistics-store'
`,
    resolveDir: resolve(__dirname, '../src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});
const compiled = { exports: {} };
new Function('module', 'require', bundle.outputFiles[0].text)(compiled, require);
const {
  position,
  accumulate,
  buildReport,
  initializeStatistics,
  statisticsBatch,
  expireStatistics,
  dayMs,
} = compiled.exports;
const utc = s => Date.parse(s) / dayMs;
const start = utc('2028-02-27');
const query = {
  player: 'A',
  start,
  end: start + 4,
  format: 'cash',
  gameType: 'all',
  scope: 'standard',
  interval: 'day',
};
function hand(props = {}) {
  return {
    format: 'cash',
    gameType: 'texas_holdem',
    bigBlind: 2,
    players: [
      { id: 'A', seat: 7, paid: 2, award: 4 },
      { id: 'B', seat: 2, paid: 2, award: 0 },
    ],
    dealerId: 'A',
    smallBlindId: 'A',
    bigBlindId: 'B',
    actions: [],
    communityCards: [],
    showdown: [],
    ...props,
  };
}
function action(phase, action, chips = 0, raised = false, playerId = 'A') {
  return { phase, action, playerId, chips, raised, automatic: false };
}
function day(...hands) {
  const result = {};
  for (const h of hands) accumulate(result, h, 'A');
  return result;
}
test('rotate seats around the real button including empty chairs and short tables', () => {
  const labels = {
    2: ['BTN/SB', 'BB'],
    3: ['BTN', 'SB', 'BB'],
    4: ['BTN', 'SB', 'BB', 'CO'],
    5: ['BTN', 'SB', 'BB', 'HJ', 'CO'],
    6: ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'],
    7: ['BTN', 'SB', 'BB', 'UTG', 'LJ', 'HJ', 'CO'],
    8: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'LJ', 'HJ', 'CO'],
    9: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO'],
    10: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'UTG+3', 'LJ', 'HJ', 'CO'],
  };
  for (const expected of Object.values(labels)) {
    const n = expected.length;
    for (let shift = 0; shift < n; shift++) {
      const players = expected.map((_, i) => ({
        id: 'p' + i,
        seat: ((i + shift) % n) * (n <= 5 ? 2 : 1),
      }));
      const h = hand({
        players: [...players].reverse(),
        dealerId: 'p0',
        smallBlindId: n === 2 ? 'p0' : 'p1',
        bigBlindId: n === 2 ? 'p1' : 'p2',
      });
      assert.deepEqual(
        players.map(p => position(h, p.id)),
        expected
      );
    }
  }
  assert.equal(
    position(hand({ players: [{ id: 'A' }, { id: 'B' }, { id: 'x' }] }), 'x'),
    'Unknown'
  );
});
test('weighted rates count hands once, short calls as calls, and repeated raises by street', () => {
  const play = hand({
    communityCards: [1, 2, 3, 4, 5],
    showdown: [{ playerId: 'A' }, { playerId: 'B' }],
    actions: [
      action('pre_flop', 'raise', 5, true),
      action('pre_flop', 'raise', 15, true, 'B'),
      action('pre_flop', 'all_in', 25, true),
      action('flop', 'check'),
      action('flop', 'bet', 8, true, 'B'),
      action('flop', 'raise', 20, true),
      action('turn', 'bet', 10, true),
      action('river', 'bet', 100, true, 'B'),
      action('river', 'all_in', 10),
    ],
  });
  const auto = hand({
    actions: [{ ...action('pre_flop', 'fold'), automatic: true }],
    communityCards: [1, 2, 3],
  });
  const partial = hand({ ...play, truncated: true });
  const rows = new Map([
    [start, day(play)],
    [start + 3, day(auto, auto, partial)],
  ]);
  const r = buildReport(query, rows),
    s = r.summary;
  assert.equal(s.handsPlayed, 4);
  assert.equal(s.trackedHands, 3);
  assert.equal(s.vpip, 33.33);
  assert.equal(s.pfr, 33.33);
  assert.equal(s.aggressionFactor, 2);
  assert.equal(s.aggressionFrequency, 66.67);
  assert.deepEqual([s.flopsSeen, s.showdowns, s.showdownWins], [1, 1, 1]);
  assert.equal(s.wentToShowdown, 100);
  assert.equal(s.wonAtShowdown, 100);
  assert.equal(s.netChips, 8);
  assert.equal(s.bigBlindsPer100, 100);
  assert.equal(r.streets[0].aggressionFactor, null);
  assert.equal(r.streets[0].aggressionFrequency, 100);
  assert.equal(r.streets[2].calls, 1);
  assert.equal(r.trends[1].vpip, null);
  assert.equal(r.trends[1].netChips, 0);
  assert.deepEqual(
    r.trends.map(t => t.cumulativeNetChips),
    [2, 2, 2, 8, 8]
  );
  assert.deepEqual(
    buildReport({ ...query, interval: 'week' }, rows).trends.map(t => [
      t.startDate,
      t.endDate,
      t.handsPlayed,
    ]),
    [
      ['2028-02-27', '2028-02-27', 1],
      ['2028-02-28', '2028-03-02', 3],
    ]
  );
  assert.deepEqual(
    buildReport({ ...query, interval: 'month' }, rows).trends.map(t => [
      t.startDate,
      t.endDate,
      t.handsPlayed,
    ]),
    [
      ['2028-02-27', '2028-02-29', 1],
      ['2028-03-01', '2028-03-02', 3],
    ]
  );
});
test('per-hand blind normalization, split awards and nullable rates', () => {
  const h = hand({
    bigBlind: 4,
    players: [
      { id: 'A', paid: 8, award: 2 },
      { id: 'B', paid: 2, award: 8 },
    ],
    showdown: [{ playerId: 'A' }, { playerId: 'B' }],
    communityCards: [1, 2, 3, 4, 5],
  });
  const s = buildReport(query, new Map([[start, day(hand(), h)]])).summary;
  assert.equal(s.handsWon, 2);
  assert.equal(s.netChips, -4);
  assert.equal(s.netBigBlinds, -0.5);
  assert.equal(s.bigBlindsPer100, -25);
  assert.equal(s.wonAtShowdown, 100);
  assert.equal(s.aggressionFrequency, null);
  assert.equal(s.vpip, 0);
});
function store(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE hands(game TEXT PRIMARY KEY,data TEXT); CREATE TABLE dealt(player TEXT, game TEXT, played INTEGER, PRIMARY KEY(player,game)); CREATE INDEX recent_deals ON dealt(player,played DESC,game DESC)'
  );
  const sql = {
    exec(query, ...params) {
      const rows = db.prepare(query).all(...params);
      rows.toArray = () => rows;
      return rows;
    },
  };
  initializeStatistics(sql);
  const insert = (id, ms, data = hand(), player = 'A') => {
    db.prepare('INSERT INTO hands VALUES(?,?)').run(id, JSON.stringify(data));
    db.prepare('INSERT INTO dealt VALUES(?,?,?)').run(player, id, start * dayMs + ms);
  };
  return { db, sql, insert };
}
test('same-timestamp keys, late arrivals, warm reads, cache expiry and account isolation', t => {
  const { db, sql, insert } = store(t);
  insert('c', 10);
  insert('e', 10);
  insert('b', 0, hand({ format: 'tournament' }));
  insert('a', dayMs, hand({ clubId: 'private', gameType: 'omaha' }));
  insert('ignored', -1);
  insert('ignored-end', 5 * dayMs);
  insert('other', 20, hand({ players: [{ id: 'B', paid: 2, award: 0 }] }), 'B');
  assert.equal(statisticsBatch(sql, query, 2), null);
  insert('d', 10);
  insert('late', 1);
  assert.equal(statisticsBatch(sql, query, 2), null);
  const result = statisticsBatch(sql, query);
  assert.equal(result.summary.handsPlayed, 4);
  assert.equal(statisticsBatch(sql, { ...query, scope: 'all' }).summary.handsPlayed, 5);
  assert.equal(
    statisticsBatch(sql, { ...query, gameType: 'omaha', scope: 'club' }).summary.handsPlayed,
    1
  );
  assert.equal(statisticsBatch(sql, { ...query, format: 'tournament' }).summary.handsPlayed, 1);
  initializeStatistics(sql);
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  assert.deepEqual(statisticsBatch(sql, query), result);
  assert.equal(changes(), before);
  insert('earliest', 0);
  assert.equal(statisticsBatch(sql, query).summary.handsPlayed, 5);
  assert.equal(statisticsBatch(sql, { ...query, player: 'B' }).summary.netChips, -2);
  assert(!JSON.stringify(result).includes('private'));
  const saved = db.prepare('SELECT data FROM player_daily_v1').all();
  assert(!/decisionMs|gameId|playerId|private|actions/.test(JSON.stringify(saved)));
  expireStatistics(sql, (start + 89) * dayMs);
  assert.equal(db.prepare('SELECT count(*) n FROM player_daily_v1').get().n, 3);
  expireStatistics(sql, (start + 90) * dayMs);
  assert.equal(db.prepare('SELECT count(*) n FROM player_daily_v1').get().n, 1);
});
test('6,001 hands resume after twelve bounded batches without missing or counting any hand twice', t => {
  const { sql, insert } = store(t);
  for (let i = 0; i <= 6000; i++) insert(String(i), i);
  for (let i = 0; i < 12; i++) assert.equal(statisticsBatch(sql, query), null);
  const r = statisticsBatch(sql, query);
  assert.equal(r.summary.handsPlayed, 6001);
  assert.equal(r.summary.netChips, 12002);
  assert.deepEqual(statisticsBatch(sql, query), r);
});

test('report orders observed positions around the table and puts unknown last', () => {
  const seats = [...hand().players,{id:'C',seat:8,paid:0,award:0}];
  const rows = day(
    hand({players:seats,dealerId:'C',smallBlindId:'B',bigBlindId:'A'}),
    hand({players:seats,dealerId:'B',smallBlindId:'A',bigBlindId:'C'}),
    hand({players:seats,dealerId:'A',smallBlindId:'C',bigBlindId:'B'}),
    hand(),
    hand({players:seats.map(p=>({...p,seat:undefined})),dealerId:'C',smallBlindId:'C',bigBlindId:'B'})
  );
  assert.deepEqual(buildReport(query,new Map([[start,rows]])).positions.map(p=>p.position),
    ['BTN','BTN/SB','SB','BB','Unknown']);
});
