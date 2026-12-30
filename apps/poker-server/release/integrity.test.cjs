const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const bundle = buildSync({
  stdin: {
    contents: `
 export * from './integrity-signals';
 export * from './integrity';
 export * from './integrity-calibration';
`,
    resolveDir: require('node:path').resolve(__dirname, '../src'),
    loader: 'ts',
  },
  format: 'cjs',
  platform: 'node',
  bundle: true,
  write: false,
  alias: { zod: require.resolve('zod/v3') },
});
const mod = { exports: {} };
new Function('module', 'require', bundle.outputFiles[0].text)(mod, require);
const { analyze, defaults, policy, calibration, review, initializeReview } = mod.exports;
const day = 86400000;
const loss = n => ({
  gameId: 'game' + n,
  completedAt: day * 10 - n,
  format: 'cash',
  tableId: 'table',
  bigBlind: 2,
  durationMs: 6500,
  players: [
    { id: 'x', paid: 24, award: 0 },
    { id: 'y', paid: 24, award: 48 },
  ],
  actions: [
    { playerId: 'x', action: 'raise', raised: true },
    { playerId: 'y', action: 'raise', raised: true },
    { playerId: 'x', action: 'fold', automatic: false },
  ],
});
const set = (n, fn = loss) => Array.from({ length: n }, (_, i) => fn(i));
const scan = (rows, rules = defaults) => analyze(rows, rules, () => undefined).findings;
test('isolated timing and XP-farming scenarios trigger and control players stay clear', () => {
  assert.deepEqual(calibration(), {
    controlHands: 1000,
    controlPlayers: 40,
    flaggedControls: 0,
    signals: [
      'action-timing',
      'alternating-raises',
      'directed-showdowns',
      'paired-timing',
      'rapid-folds',
      'regular-timing',
    ],
  });
});
test('automatic, split, truncated, sub-threshold and multiway hands are never directed losses', () => {
  const rows = set(40);
  for (const row of rows.slice(0, 10)) row.actions.at(-1).automatic = true;
  for (const row of rows.slice(10, 20)) row.players[0].award = 1;
  for (const row of rows.slice(20, 30)) row.truncated = true;
  for (const row of rows.slice(30, 35)) row.players.push({ id: 'z', paid: 2, award: 0 });
  for (const row of rows.slice(35)) row.bigBlind = 4;
  assert.deepEqual(scan(rows), []);
});
test('separate clubs, cash and tournament scopes and count each signal family once', () => {
  const rows = set(6);
  for (let i = 0; i < 2; i++) rows[i].clubId = 'private';
  for (let i = 2; i < 4; i++) rows[i].format = 'tournament';
  assert.deepEqual(scan(rows), []);
  rows.push(loss(7));
  const [row] = scan(rows);
  assert.equal(row.score, 65);
  assert.equal(row.signals[0].related, 'y');
  assert.equal(scan(rows, { ...defaults, alertScore: 70 })[0].alert, false);
  const more = set(4, i => ({ ...loss(50 + i), clubId: 'private' }));
  assert.equal(scan(rows.concat(more))[0].score, 65);
  assert(!policy.safeParse({ ...defaults, alertScore: 1.5 }).success);
  assert(!policy.safeParse({ ...defaults, ban: true }).success);
});
test('automatic play and identical single-action shortcuts do not count toward timing evidence', () => {
  const rows = set(40);
  for (const h of rows)
    h.actions = [
      { action: 'fold', playerId: 'x', automatic: true, phase: 'pre_flop', decisionMs: 100 },
    ];
  assert.deepEqual(scan(rows), []);
  for (const h of rows) {
    h.actions[0].automatic = false;
    h.bigBlind = 10;
  }
  assert.deepEqual(scan(rows), []);
});
test('a second street or missing third-party action is not coordinated play', () => {
  const rows = set(5);
  for (const h of rows) {
    h.players.push({ id: 'z', paid: 8, award: 0 });
    h.actions.splice(1, 0, { playerId: 'z', action: 'call', phase: 'flop' });
  }
  assert.deepEqual(scan(rows), []);
  for (const h of rows) h.actions[1].phase = undefined;
  assert.deepEqual(
    scan(rows).map(x => x.score),
    [60, 60]
  );
});
test('bounded scheduled report survives reopen, independent league grouping, idempotence, expiry and stale edits', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql = {
    exec(q, ...args) {
      const rows = db.prepare(q).all(...args);
      rows.toArray = () => rows;
      rows.rowsRead = rows.length;
      return rows;
    },
  };
  initializeReview(sql);
  db.exec(
    'CREATE TABLE hands(game TEXT PRIMARY KEY,played INTEGER,data TEXT);CREATE TABLE events(id TEXT PRIMARY KEY,data TEXT)'
  );
  db.prepare('INSERT INTO events VALUES(?,?)').run('table', JSON.stringify({ seasonId: 'season' }));
  const insert = db.prepare('INSERT INTO hands VALUES(?,?,?)');
  for (const h of set(3001)) {
    h.format = 'tournament';
    insert.run(h.gameId, h.completedAt, JSON.stringify(h));
  }
  const now = day * 10;
  const read = async (input = {}, stamp = now) =>
    (await review(sql, { mode: 'review', ...input }, stamp)).json();
  const r = await read();
  assert(r.limited);
  assert.equal(r.sampled, 3000);
  assert.equal(r.totals.league, 3000);
  assert.equal(r.findings[0].signals[0].pool, 'league');
  assert.equal(r.findings[0].signals[0].examples.length, 4);
  assert.equal(r.meter.newHands, 3000);
  initializeReview(sql);
  assert.equal(review(sql, { mode: 'scheduled' }, now + 1).status, 204);
  assert.deepEqual(await read(), r);
  assert.equal((await read({ id: 'y' })).matches, 1);
  assert.deepEqual((await read({ id: 'other' })).findings, []);
  assert.equal(review(sql, { mode: 'policy', revision: 2, rules: defaults }, now).status, 409);
  const changed = await read({
    mode: 'policy',
    rules: { ...defaults, minimumLossBB: 100 },
    revision: 0,
  });
  assert.equal(changed.alerts, 0);
  assert.equal(changed.meter.estimatedUsdPer1000, null);
  review(sql, { mode: 'scheduled' }, now + day * 8);
  assert.equal((await read({}, now + day * 8)).sampled, 0);
});
test('directed showdown evidence excludes forced play, ties, mixed scopes and reciprocal transfers', () => {
  const hand = n => ({
    ...loss(n),
    showdown: [{ playerId: 'x' }, { playerId: 'y' }],
    actions: [
      { playerId: 'y', action: 'raise', raised: true },
      { playerId: 'x', action: 'call' },
    ],
  });
  const found = scan(set(6, hand));
  assert.equal(found.length, 2);
  assert(found.every(f => f.score === 45 && !f.alert && f.signals[0].examples.length === 4));
  for (const edit of [
    h => (h.truncated = true),
    h => (h.clubId = 'other'),
    h => (h.format = 'tournament'),
    h => (h.actions[0].automatic = true),
    h => h.showdown.pop(),
    h => h.players.forEach(p => (p.award = 24)),
  ]) {
    const rows = set(6, hand);
    edit(rows[0]);
    assert.deepEqual(scan(rows), []);
  }
  const rows = set(10, hand);
  for (const h of rows.slice(0, 4)) {
    h.players.reverse();
    h.players[0].award = 0;
    h.players[1].award = 48;
    h.actions[1].playerId = 'y';
    h.actions[0].playerId = 'x';
  }
  assert.deepEqual(scan(rows), []);
});
test('paired timing requires independent tables, variable decisions, enough manual samples and one scope', () => {
  const hand = n => ({
    ...loss(n),
    tableId: 't' + (n % 2),
    actions: ['x', 'y'].map(playerId => ({
      playerId,
      action: n % 3 ? 'check' : 'call',
      decisionMs: 500 + n * 100,
    })),
  });
  assert.deepEqual(
    scan(set(20, hand)).map(f => f.score),
    [35, 35]
  );
  for (const patch of [
    h => (h.actions[0].automatic = true),
    h => (h.clubId = 'club'),
    h => (h.actions[1].decisionMs += 70),
  ]) {
    const rows = set(20, hand);
    patch(rows[0]);
    assert.deepEqual(scan(rows), []);
  }
  assert.deepEqual(scan(set(20, n => ({ ...hand(n), tableId: 'single' }))), []);
});
