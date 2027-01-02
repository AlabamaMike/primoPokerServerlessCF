// Local to a release. Five overlapping loads and four independent, low-rate
// probes. Reserve the full non-hibernating duration, even when tables sleep.
const assert = require('node:assert/strict');
const minute = 60000;
const interval = 15 * minute;
const ceiling = 50;
const recoveryMs = 3000;

// One budget from the original close. Race the work as well as cancelling it
// so even a transport that ignores abort cannot hold the run open.
async function withRecoveryDeadline(at, onTimeout, work) {
  const controller = new AbortController();
  const { signal } = controller;
  const end = at + recoveryMs;
  const expire = () => {
    const error = Error('Transport recovery exceeded three seconds');
    onTimeout(error.message);
    controller.abort(error);
    return error;
  };
  const checkDeadline = () => {
    signal.throwIfAborted();
    const now = Date.now();
    if (now >= end) throw expire();
    return now - at;
  };
  let timer;
  try {
    checkDeadline();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(expire()), end - Date.now());
    });
    await Promise.race([work(signal, checkDeadline), timeout]);
    return checkDeadline();
  } catch (error) {
    // A failed parallel read also cancels its siblings.
    controller.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
function plan(role) {
  assert(['load', 'probe'].includes(role));
  const load = role === 'load';
  return {
    load,
    tables: load ? 200 : 1,
    sockets: load ? 1050 : 5,
    maxLosses: load ? 50 : 1,
    duration: (load ? 310 : 288) * minute,
    maxUSD: load ? 9.6 : 0.5,
  };
}
function estimate(role, usage) {
  const { tables } = plan(role);
  // USD at gross rates, no shared allowances. Per-operation allowance includes
  // downstream work. A model and traffic stop, never a provider billing limit.
  return (
    (tables * 345 * 60 * 0.128 * 12.5) / 1e6 +
    (usage.http + usage.frames + usage.connections) * 0.00004 +
    usage.pings * 0.00000001
  );
}
function summarize(samples) {
  return Object.fromEntries(
    Object.entries(samples).map(([name, values]) => {
      const sorted = [...values].sort((a, b) => a - b);
      const q = percent => sorted[Math.ceil((sorted.length * percent) / 100) - 1];
      return [name, { n: values.length, p50: q(50), p95: q(95), p99: q(99), max: sorted.at(-1) }];
    })
  );
}
function budget(role, usage) {
  for (const field of ['http', 'frames', 'connections', 'pings']) {
    assert(Number.isSafeInteger(usage[field]) && usage[field] >= 0, 'Invalid usage');
  }
  const usd = estimate(role, usage);
  assert(usd <= plan(role).maxUSD, 'Staging spend limit');
  return usd;
}
function latency(stats, count) {
  for (const [key, limit] of Object.entries({ full: 2500, compactFull: 2500, unchanged: 1500 })) {
    assert(stats[key]?.n >= count && stats[key].p95 <= limit, 'Sync latency or coverage: ' + key);
  }
}
// Never retry an unexplained normal close or a policy / session refusal.
function transportClose(code, reason, socket, pendingJoin) {
  if (socket?.refused || socket?.expectedClose) return false;
  if (socket?.pendingReplies) {
    // No outstanding action, cash-out or other request may be replayed.
    if (socket.pendingReplies !== 1 || pendingJoin?.socket !== socket || !socket.verifiedTable)
      return false;
  }
  if (code === 1001)
    return (
      socket?.verifiedTable === true && (socket.pendingReplies === 0 || socket.pendingReplies === 1)
    );
  return code === 1006 || (code === 4011 && reason === 'Table transport error');
}
function lossCount(losses) {
  let total = 0;
  for (const [code, n] of Object.entries(losses)) {
    assert(
      ['1001', '1006', '4011'].includes(code) && Number.isSafeInteger(n) && n > 0,
      'Unexpected close'
    );
    total += n;
  }
  return total;
}
// Subtract every closure, even those already restored. The remaining
// uninterrupted transports alone must meet the load target.
function verifyRecovery(p, r) {
  assert(
    Number.isSafeInteger(r.unplannedCloses) &&
      r.unplannedCloses >= 0 &&
      r.unplannedCloses <= p.maxLosses,
    'Transport churn'
  );
  assert.equal(r.unplannedCloses, lossCount(r.losses));
  assert.equal(r.transportSignals, r.losses[4011] ?? 0);
  assert.equal(r.goingAwayRecovered, r.losses[1001] ?? 0);
  assert.equal(r.uninterruptedFloor, p.sockets - r.unplannedCloses);
  if (p.load) assert(r.uninterruptedFloor >= 1000);
  assert.equal(r.recovered, r.unplannedCloses);
  const { interrupted, adopted, retried } = r.joinRecovery;
  assert([interrupted, adopted, retried].every(n => Number.isSafeInteger(n) && n >= 0));
  assert(interrupted === adopted + retried && interrupted <= r.recovered, 'Missing join proof');
  assert.equal(r.timings.reconcileJoin?.n ?? 0, interrupted + retried, 'Missing join snapshots');
  if (r.recovered) {
    assert.equal(r.timings.recovery.n, r.recovered);
    assert(r.timings.recovery.max >= 0 && r.timings.recovery.max <= recoveryMs);
  }
}
function reportMarkdown(reports, proof) {
  const lines = [
    '## Phase 8F staging measurements',
    'Covered ' +
      proof.hours.toFixed(2) +
      ' continuous hours with at least 1,000 authenticated sockets and 200 funded tables. Each load used 1,050 sessions, held 200 seats between rounds and reached 400 playing seats. Counts exclude overlapping clients.',
    'The clients reconciled ' +
      proof.hands +
      ' payouts across all loads and probes. Modeled cost was $' +
      proof.estimatedUSD.toFixed(2) +
      ' of $' +
      proof.limitUSD +
      '. See the artifact for percentiles, bytes and per-phase timings.',
    '',
    '| Client | Country and edge | Full p95 / n | Compact full p95 / n | Unchanged p95 / n | Payout p95 | Reconnect p95 | Losses / recovered / max ms | 1001 recovered | Joins adopted / retried | Wallets | Estimated USD |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of reports) {
    const ms = m => m.p95 + ' ms / ' + m.n;
    lines.push(
      '| ' +
        [
          r.id,
          r.location.country + ' ' + r.location.edges.join(', '),
          ms(r.timings.full),
          ms(r.timings.compactFull),
          ms(r.timings.unchanged),
          r.timings.payout.p95 + ' ms',
          r.timings.reconnect.p95 + ' ms',
          [r.unplannedCloses, r.recovered, r.timings.recovery?.max ?? '—'].join(' / '),
          r.goingAwayRecovered,
          [r.joinRecovery.adopted, r.joinRecovery.retried].join(' / '),
          r.walletChecks,
          r.estimatedUSD.toFixed(3),
        ].join(' | ') +
        ' |'
    );
  }
  return lines.join('\n') + '\n';
}
function verify(reports, sha, run, now = Date.now()) {
  assert.equal(reports.length, 9);
  const ids = new Set();
  let usd = 0,
    hands = 0,
    first,
    last;
  for (const r of reports) {
    assert.equal(r.sha, sha);
    assert.equal(r.run, run);
    assert.match(r.id, /^(load-[1-5]|probe-[1-4])$/);
    assert(!ids.has(r.id), 'Duplicate interval');
    ids.add(r.id);
    const role = r.id.split('-')[0],
      p = plan(role);
    assert(
      r.start > now - 30 * 60 * minute && r.end <= now + minute && r.end - r.start >= p.duration,
      'Short or stale interval'
    );
    assert.equal(r.sockets, p.sockets);
    assert.equal(r.fundedTables, p.tables);
    assert.equal(r.fundedSeats, p.tables);
    assert.equal(r.spectators, p.sockets - p.tables);
    verifyRecovery(p, r);
    assert.equal(r.walletChecks, p.tables * 2);
    assert.equal(r.logouts, p.sockets);
    assert.equal(r.payouts, r.hands);
    const rounds = Math.ceil(p.duration / interval);
    assert.equal(r.hands, p.tables * rounds);
    assert.equal(r.hands, r.timings.payout.n);
    assert.equal(r.peakFundedSeats, p.tables * 2);
    assert.deepEqual(
      r.ramp.map(x => x.tables),
      p.load ? [20, 40, 100, 200] : [1]
    );
    let previous = 0;
    for (const tier of r.ramp) {
      assert.equal(tier.fundedSeats, tier.tables);
      assert.equal(tier.sockets, tier.tables === p.tables ? p.sockets : 5 * tier.tables);
      assert.equal(tier.spectators, tier.sockets - tier.tables);
      latency(tier.stats, tier.sockets - previous);
      previous = tier.sockets;
    }
    assert(r.timings.payout.p95 <= 1500 && r.timings.reconnect.p95 <= 3000);
    assert(r.timings.reconnect.n >= rounds && r.maxPulseGapMs <= 90000);
    assert(r.location.edges.length > 0 && /^[A-Z]{2}$/.test(r.location.country));
    latency(r.timings, p.sockets);
    const measured = budget(role, r.usage);
    assert.equal(r.estimatedUSD, measured);
    usd += measured;
    hands += r.hands;
  }
  for (const r of reports.filter(x => x.id.startsWith('load-')).sort((a, b) => a.start - b.start)) {
    first ??= r.start;
    assert(!last || r.start <= last, 'Gap between load clients');
    last = Math.max(last || 0, r.end);
  }
  assert(last - first >= 24 * 60 * minute, 'Missing 24-hour coverage');
  assert(usd <= ceiling);
  return {
    hours: (last - first) / 3600000,
    sockets: 1000,
    fundedTables: 200,
    fundedSeats: 200,
    spectators: 800,
    hands,
    estimatedUSD: usd,
    limitUSD: ceiling,
    run,
    sha,
  };
}
module.exports = {
  withRecoveryDeadline,
  plan,
  minute,
  interval,
  budget,
  summarize,
  latency,
  verify,
  verifyRecovery,
  transportClose,
  lossCount,
  reportMarkdown,
};
