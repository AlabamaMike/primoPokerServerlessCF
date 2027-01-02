const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  plan,
  budget,
  latency,
  verify,
  minute,
  summarize,
  transportClose,
} = require('./endurance-policy.cjs');
const sha = 'e'.repeat(64),
  run = '25',
  now = Date.now();
function evidence() {
  return Array.from({ length: 9 }, (_, i) => {
    const role = i < 5 ? 'load' : 'probe',
      seq = i < 5 ? i : i - 5;
    const p = plan(role),
      end = now - ((4 - seq) * 288 + 1) * minute;
    const rounds = p.load ? 21 : 20;
    const n = p.tables * rounds;
    const stats = {
      full: { n: p.sockets, p95: 321 },
      compactFull: { n: p.sockets, p95: 255 },
      unchanged: { n: p.sockets, p95: 191 },
    };
    const usage = {
      http: p.sockets * 10,
      connections: p.sockets + rounds,
      frames: p.sockets * 38,
      pings: p.sockets * 750,
    };
    return {
      id: role + '-' + (seq + 1),
      sha,
      run,
      start: end - p.duration,
      end,
      location: { country: 'US', edges: ['LAX'] },
      sockets: p.sockets,
      fundedTables: p.tables,
      fundedSeats: p.tables,
      spectators: p.sockets - p.tables,
      peakFundedSeats: p.tables * 2,
      unplannedCloses: 0,
      losses: {},
      transportSignals: 0,
      goingAwayRecovered: 0,
      joinRecovery: { interrupted: 0, adopted: 0, retried: 0 },
      recovered: 0,
      uninterruptedFloor: p.sockets,
      walletChecks: p.tables * 2,
      logouts: p.sockets,
      hands: n,
      payouts: n,
      ramp: (p.load ? [20, 40, 100, 200] : [1]).map(tables => ({
        tables,
        fundedSeats: tables,
        spectators: tables === p.tables ? p.sockets - tables : tables * 4,
        sockets: tables === p.tables ? p.sockets : tables * 5,
        stats,
      })),
      usage,
      estimatedUSD: budget(role, usage),
      maxPulseGapMs: 25500,
      timings: { ...stats, payout: { n, p95: 300 }, reconnect: { n: rounds, p95: 450 } },
    };
  });
}
test('continuous coverage merges staggered loads without counting probe time or doubling overlaps', () => {
  const ok = verify(evidence().reverse(), sha, run, now);
  assert.equal(ok.hours, 1462 / 60);
  assert.equal(ok.hands, 21080);
  assert(ok.estimatedUSD > 30 && ok.estimatedUSD < 50);
});
test('rejects partial, drifted, slow, gapped, unbalanced or over-budget reports', () => {
  for (const breakIt of [
    r => r.pop(),
    r => (r[0].id = 'load-2'),
    r => (r[1].sha = 'old'),
    r => (r[2].run = 'other'),
    r => r[3].end--,
    r => {
      r[1].start += 23 * minute;
      r[1].end += 23 * minute;
    },
    r => r[1].sockets--,
    r => r[8].logouts--,
    r => r[1].spectators++,
    r => r[4].peakFundedSeats--,
    r => r[0].hands--,
    r => r[4].payouts--,
    r => r[3].walletChecks--,
    r => r[2].unplannedCloses++,
    r => (r[3].timings.full.p95 = 9058),
    r => (r[3].timings.unchanged.n = 0),
    r => r[2].ramp.pop(),
    r => (r[4].usage.http = 150000),
    r => (r[2].maxPulseGapMs = 92000),
    r => (r[3].location.edges = []),
  ]) {
    const r = evidence();
    breakIt(r);
    assert.throws(() => verify(r, sha, run, now), String(breakIt));
  }
  assert.throws(() => budget('probe', { http: Infinity }));
  assert.throws(() => verify(evidence(), sha, run, now + 24 * 60 * minute));
});
test('nearest-rank latency metrics preserve individual sample counts and tails', () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(summarize({ hot: values }).hot, { n: 100, p50: 50, p95: 95, p99: 99, max: 100 });
  assert.throws(() => latency({}, 100));
});
test('transport losses require proven recovery and capacity even after subtracting every close', () => {
  const reports = evidence(),
    r = reports[0];
  r.unplannedCloses = r.recovered = r.losses[1006] = 50;
  r.uninterruptedFloor = 1000;
  r.timings.recovery = { n: 50, max: 3000 };
  assert.equal(verify(reports, sha, run, now).sockets, 1000);
  for (const change of [
    x => x.recovered--,
    x => x.uninterruptedFloor--,
    x => x.timings.recovery.max++,
    x => x.timings.recovery.n--,
    x => (x.losses[1008] = 1),
    x => {
      x.unplannedCloses = x.recovered = x.losses[1006] = x.timings.recovery.n = 51;
      x.uninterruptedFloor--;
    },
  ]) {
    const copy = structuredClone(reports);
    change(copy[0]);
    assert.throws(() => verify(copy, sha, run, now));
  }
});
test('absent a verified session only missing frames and the exact table error signal permit recovery', () => {
  assert(transportClose(1006, ''));
  assert(transportClose(4011, 'Table transport error'));
  for (const code of [1000, 1001, 1008, 1011, 4003, 4008]) {
    assert(!transportClose(code, 'Table transport error'));
  }
  assert(!transportClose(4011, ''));
  assert(!transportClose(4011, 'Session revoked'));
  const reports = evidence(),
    r = reports[0];
  r.losses = { 1006: 28, 4011: 1 };
  r.unplannedCloses = r.recovered = 29;
  r.uninterruptedFloor = 1021;
  r.timings.recovery = { n: 29, max: 1705 };
  assert.throws(() => verify(reports, sha, run, now));
  r.transportSignals = 1;
  verify(reports, sha, run, now);
  r.losses = { 1000: 28, 4011: 1 };
  assert.throws(() => verify(reports, sha, run, now));
});
test('going away requires an established, idle transport and no refusal', () => {
  const idle = { verifiedTable: true, pendingReplies: 0 };
  for (const reason of ['', 'Going Away', 'unspecified remote maintenance']) {
    assert(transportClose(1001, reason, idle));
  }
  for (const change of [
    { verifiedTable: false },
    { pendingReplies: 1 },
    { refused: true },
    { expectedClose: true },
  ])
    assert(!transportClose(1001, 'Going Away', { ...idle, ...change }));
  for (const code of [1000, 1008, 1011, 4003, 4008]) {
    assert(!transportClose(code, 'Going Away', idle));
  }
});
test('going away counts against capacity and requires separate recovery evidence', () => {
  const reports = evidence(),
    r = reports[0];
  r.losses = { 1006: 4, 1001: 1 };
  r.unplannedCloses = r.recovered = 5;
  r.timings.recovery = { n: 5, max: 862 };
  r.uninterruptedFloor = 1045;
  assert.throws(() => verify(reports, sha, run, now));
  r.goingAwayRecovered = 1;
  verify(reports, sha, run, now);
  for (const change of [
    x => x.recovered--,
    x => x.goingAwayRecovered++,
    x => x.uninterruptedFloor++,
    x => (x.timings.recovery.max = 3001),
    x => {
      x.losses[1001] = x.goingAwayRecovered = 47;
      x.unplannedCloses = x.recovered = x.timings.recovery.n = 51;
      x.uninterruptedFloor = 999;
    },
  ]) {
    const copy = structuredClone(reports);
    change(copy[0]);
    assert.throws(() => verify(copy, sha, run, now));
  }
});

test('only a single pending join on the original verified socket can be reconciled', () => {
  for (const [code, reason] of [
    [1006, ''],
    [1001, 'Going Away'],
    [4011, 'Table transport error'],
  ]) {
    const socket = { verifiedTable: true, pendingReplies: 1 };
    assert(transportClose(code, reason, socket, { socket }));
    assert(!transportClose(code, reason, socket));
    assert(!transportClose(code, reason, socket, { socket: { ...socket } }));
    for (const change of [
      { refused: true },
      { expectedClose: true },
      { pendingReplies: 2 },
      { verifiedTable: false },
    ]) {
      const other = { ...socket, ...change };
      assert(!transportClose(code, reason, other, { socket: other }));
    }
    for (const blocked of [1000, 1008, 4011]) {
      assert(!transportClose(blocked, 'Session revoked', socket, { socket }));
    }
  }
});

test('each interrupted join must have one outcome and count as a recovered loss', () => {
  const reports = evidence(),
    r = reports[0];
  r.unplannedCloses = r.recovered = r.losses[1006] = 2;
  r.uninterruptedFloor -= 2;
  r.timings.recovery = { n: 2, max: 3000 };
  r.timings.reconcileJoin = { n: 3 };
  r.joinRecovery = { interrupted: 2, adopted: 1, retried: 1 };
  verify(reports, sha, run, now);
  r.timings.reconcileJoin.n--;
  assert.throws(() => verify(reports, sha, run, now));
  r.timings.reconcileJoin.n++;
  for (const change of [
    { adopted: 0 },
    { retried: 0 },
    { adopted: 3, retried: -1 },
    { interrupted: 3, retried: 2 },
    { adopted: 0.5, retried: 1.5 },
  ]) {
    const copy = structuredClone(reports);
    Object.assign(copy[0].joinRecovery, change);
    assert.throws(() => verify(copy, sha, run, now));
  }
});
