// No provider credentials, target option or player data in the output.
const { writeFileSync } = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const {
  plan,
  minute,
  interval,
  budget,
  summarize,
  latency,
  verifyRecovery,
  withRecoveryDeadline,
  transportClose,
  lossCount,
} = require('./endurance-policy.cjs');
const {
  api,
  check,
  parallel,
  expect,
  connect,
  addRoom,
  clients,
  rooms,
  losses,
  usage,
  edges,
  origin,
} = require('./capacity.cjs');

const { buyIn, initialBalance, reconcileJoin } = require('./endurance-join.cjs');
const joinRecovery = { interrupted: 0, adopted: 0, retried: 0 };

const [id, sha] = process.argv.slice(2);
const role = id.split('-')[0],
  p = plan(role);
const run = process.env.GITHUB_RUN_ID;
const started = Date.now(),
  samples = {},
  ramp = [];
let githubFailures = 0;
let stop,
  prior = started,
  maxPulseGapMs = 0,
  payouts = 0,
  walletChecks = 0,
  logouts = 0;
const record = (k, n) => (samples[k] ??= []).push(n);
const restoring = new Set();
let recovered = 0;
let transportSignals = 0;
let goingAwayRecovered = 0;

async function restore(u, code, join, signal, checkDeadline) {
  if (code === 1001) {
    // Spread simultaneous departures. Include delay and build verification
    // in the same three-second budget as authentication and private resync.
    await sleep(50 + Math.floor(Math.random() * 150), undefined, { signal });
    checkDeadline();
    await health(signal);
  }
  checkDeadline();
  await reconnect(u, join, signal, checkDeadline);
  check(u.ws.readyState === 1 && !u.ws.refused, 'Replacement socket unavailable');
}

function watchTransport(u) {
  u.onLoss = (code, reason, ageMs) => {
    // Only emit fixed categories. Close reasons may include private data.
    const at = Date.now();
    const join = u.pendingJoin?.socket === u.ws && u.ws.pendingReplies === 1 ? u.pendingJoin : null;
    const signal = transportClose(code, reason, u.ws, join);
    if (join) joinRecovery.interrupted++;
    let category = reason ? 'other' : 'empty';
    if (code === 1001) category = 'going-away';
    else if (signal) category = code === 4011 ? 'table-error' : 'no-frame';
    else if (['Table closed', 'Club event ended', 'Closed'].includes(reason)) category = reason;
    console.log(
      'Unexpected socket close',
      JSON.stringify({
        code,
        category,
        edge: u.ws.edge,
        eligible: signal,
        pendingReplies: u.ws.pendingReplies,
        refused: !!u.ws.refused,
        ageMs,
        funded: !!u.joined,
        joining: !!join,
        restoring: !!u.recovery,
        lastPongMs: u.pong ? Date.now() - u.pong : null,
      })
    );
    if (stop) return;
    if (
      !signal ||
      Object.values(losses).reduce((sum, n) => sum + n, 0) > p.maxLosses ||
      u.recovery
    ) {
      stop = 'Unrecoverable transport loss ' + code;
      return;
    }
    if (code === 4011) transportSignals++;
    const task = withRecoveryDeadline(
      at,
      reason => {
        stop ??= reason;
      },
      (abortSignal, checkDeadline) => restore(u, code, join, abortSignal, checkDeadline)
    )
      .then(ms => {
        record('recovery', ms);
        if (join) joinRecovery[join.outcome]++;
        recovered++;
        if (code === 1001) goingAwayRecovered++;
        console.log(
          'Verified transport recovery',
          code,
          ms,
          join?.outcome ?? (u.joined ? 'funded' : 'spectator')
        );
      })
      .catch(() => {
        stop ??= join ? 'Failed join reconciliation' : 'Failed transport recovery';
      })
      .finally(() => {
        delete u.recovery;
        restoring.delete(task);
      });
    if (join) join.recovery = task;
    u.recovery = task;
    restoring.add(task);
  };
}
async function stable() {
  while (restoring.size) await Promise.all([...restoring]);
  safe();
  check(lossCount(losses) === recovered, 'Lost connection without a verified recovery');
}
function safe() {
  check(!stop, stop);
  check(Date.now() - started < 335 * minute, 'Runtime limit');
  check(lossCount(losses) <= p.maxLosses, 'Unplanned socket loss');
  check(!clients.some(u => u.leak), 'Spectator card disclosure');
  budget(role, usage);
}
async function peers() {
  // Stop the staggered chain if a parallel client failed, even when it was
  // the other half of a previous window. Only the workflow can supply this.
  if (!process.env.GH_READ) return;
  try {
    const url =
      'https://api.github.com/repos/' +
      process.env.GITHUB_REPOSITORY +
      '/actions/runs/' +
      run +
      '/jobs?per_page=100';
    const r = await fetch(url, {
      headers: { Authorization: 'Bearer ' + process.env.GH_READ },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw Error('Run unavailable');
    const jobs = (await r.json()).jobs;
    if (jobs.some(j => ['failure', 'cancelled', 'timed_out'].includes(j.conclusion)))
      stop = 'Peer failed';
    githubFailures = 0;
  } catch {
    if (++githubFailures >= 3) stop = 'Peer status unavailable';
  }
}
async function health(signal) {
  const h = await api('health?probe=' + crypto.randomUUID(), undefined, undefined, signal);
  check(
    h.environment === 'staging' && h.status === 'healthy' && h.version === sha.slice(0, 12),
    'Staging changed or unhealthy'
  );
  safe();
}
async function until(time) {
  while (Date.now() < time) {
    safe();
    await sleep(Math.min(5000, time - Date.now()));
  }
}
async function refresh(u) {
  const tokens = await api('auth/refresh', null, { refreshToken: u.refresh });
  u.token = tokens.accessToken;
  u.refresh = tokens.refreshToken;
}
function pulse() {
  const now = Date.now();
  maxPulseGapMs = Math.max(maxPulseGapMs, now - prior);
  prior = now;
  if (maxPulseGapMs > 90000) stop = 'Client sampling gap';
  for (const u of clients)
    if (u.ws?.readyState === 1) {
      if (u.firstPing && now - (u.pong || u.firstPing) > 90000) stop = 'Unresponsive socket';
      u.firstPing ??= now;
      usage.pings++;
      u.ws.send('ping');
    }
}
async function sync(u, key, version, signal) {
  const before = Date.now();
  const { payload: v, bytes } = await expect(
    u,
    'state_sync_response',
    {
      type: 'request_state_sync',
      payload: { compact: key !== 'full', knownVersion: version, profile: true },
    },
    signal
  );
  record(key, Date.now() - before);
  record(key + 'Bytes', bytes);
  for (const k of ['queueMs', 'loadMs', 'sessionMs']) {
    check(Number.isFinite(v.profile?.[k]), 'Missing staging phase');
    record(key + '.' + k, v.profile[k]);
  }
  if (key === 'unchanged') {
    check(
      v.syncResult.type === 'unchanged' && v.currentVersion === version && !v.tableState,
      'Compact version mismatch'
    );
  } else {
    check(
      v.syncResult.type === 'full' &&
        v.tableState.tableId === u.room.id &&
        !JSON.stringify(v).includes('holeCards') &&
        (key === 'reconcileJoin' || (v.isPlayer === !!u.joined && v.isSpectator === !u.joined)),
      'Private sync or membership mismatch'
    );
    check(!!v.syncResult.snapshot === (key === 'full'), 'Unexpected duplicate snapshot');
  }
  return v;
}
async function profile(users) {
  const from = samples.full?.length ?? 0;
  await parallel(users, 16, async u => {
    safe();
    await sync(u, 'full');
    const v = await sync(u, 'compactFull');
    await sync(u, 'unchanged', v.currentVersion);
  });
  const stats = summarize(
    Object.fromEntries(['full', 'compactFull', 'unchanged'].map(k => [k, samples[k].slice(from)]))
  );
  console.log('Sync samples', JSON.stringify(stats));
  latency(stats, users.length);
  return stats;
}
async function sendJoin(u, signal) {
  const { payload } = await expect(
    u,
    'join_table_success',
    {
      type: 'join_table',
      payload: { buyIn },
    },
    signal
  );
  check(
    payload.success === true &&
      payload.tableId === u.room.id &&
      [0, 1].includes(payload.position?.seat) &&
      payload.waiting === false,
    'Invalid join acknowledgement'
  );
  return payload.position.seat;
}
async function seat(u) {
  if (u.recovery) await u.recovery;
  safe();
  const t = Date.now();
  const join = { socket: u.ws };
  u.pendingJoin = join;
  // Cards can precede the reply. Keep uncertain joins pending for cleanup.
  try {
    await sendJoin(u);
  } catch (error) {
    // The close handler owns the only replacement and runs before expect rejects.
    if (error.code !== 'SOCKET_CLOSED' || !join.recovery) throw error;
    await join.recovery;
    safe();
    check(join.outcome, 'Interrupted join not reconciled');
  }
  delete u.pendingJoin;
  record('join', Date.now() - t);
  u.joined = u.seated = true;
}
async function stand(u) {
  const t = Date.now();
  const { payload: v } = await expect(u, 'stand_up_success', { type: 'stand_up', payload: {} });
  check(!v.pending && v.cashedOut === u.stack, 'Wrong cash-out');
  record('leave', Date.now() - t);
  u.joined = u.seated = false;
}
async function prepare(r) {
  const [a, b] = r.group;
  b.stack = buyIn;
  await seat(b);
  // A single edge departure can also take out the other player's socket.
  if (a.recovery) await a.recovery;
  safe();
  const { tableState: v } = await sync(a, 'deal');
  check(
    v.isActive &&
      v.players.length === 2 &&
      v.players.every(x => x.chips + x.currentBet === r.group.find(y => y.id === x.id)?.stack),
    'Funded stack mismatch'
  );
  const actor = r.group.slice(0, 2).find(u => u.id === v.activePlayerId);
  check(actor && !r.scripted.has(v.gameState.gameId), 'Missing or repeated hand');
  r.game = { actor, gameId: v.gameState.gameId, deadline: v.gameState.deadline };
}
async function settle(r) {
  safe();
  const { actor, gameId } = r.game;
  const [a, b] = r.group,
    winner = actor === a ? b : a;
  const t = Date.now();
  const { payload: v } = await expect(actor, 'hand_complete', {
    type: 'player_action',
    payload: { action: 'fold', expectedGameId: gameId },
  });
  record('payout', Date.now() - t);
  check(
    v.gameId === gameId &&
      v.refunds?.length === 1 &&
      v.refunds[0].amount === 1 &&
      v.refunds[0].playerId === winner.id &&
      v.pots.length === 1 &&
      v.pots[0].amount === 2 &&
      v.winners.length === 1 &&
      v.winners[0].playerId === winner.id &&
      v.winners[0].amount === 2,
    'Invalid settlement'
  );
  r.scripted.add(gameId);
  payouts++;
  winner.stack++;
  actor.stack--;
  b.net = (b.net ?? 0) + b.stack - buyIn;
  await stand(b);
}
async function reconnect(u, join, signal, checkDeadline) {
  // Establish the replacement before retiring the previous transport.
  const previous = u.ws,
    t = Date.now();
  try {
    await connect(u, true, signal);
    checkDeadline?.();
    if (join) {
      const socket = u.ws;
      const guard = () => {
        safe();
        checkDeadline();
        check(
          u.ws === socket && socket.verifiedTable && socket.readyState === 1 && !socket.refused,
          'Join recovery unavailable'
        );
      };
      const read = async () => {
        guard();
        const [snapshot, { currentSeat }, wallet] = await Promise.all([
          sync(u, 'reconcileJoin', undefined, signal),
          api('matchmaking?tableId=' + u.room.id, u, undefined, signal),
          api('wallet/balance', u, undefined, signal),
        ]);
        return { snapshot, currentSeat, wallet };
      };
      join.outcome = await reconcileJoin(u, read, () => sendJoin(u, signal), guard);
    } else {
      await sync(u, 'resume', undefined, signal);
    }
    record('reconnect', Date.now() - t);
  } finally {
    previous.expectedClose = true;
    previous.close();
  }
}
async function verifyPopulation() {
  await stable();
  check(
    clients.every(u => u.ws.readyState === 1) &&
      rooms.every(
        r =>
          r.group[0].joined &&
          !r.group[1].joined &&
          !r.duplicate &&
          r.scripted.size === r.completed.size &&
          [...r.scripted].every(g => r.completed.has(g))
      ),
    'Incomplete population or hand journal'
  );
}
async function exercise(location) {
  const targets = p.load ? [20, 40, 100, 200] : [1];
  for (const n of targets) {
    await health();
    const offset = rooms.length;
    await parallel(Array(n - offset), 3, async (_, i) => {
      safe();
      const reserve = n === p.tables && i < p.sockets - p.tables * 5;
      const r = await addRoom(reserve ? 6 : 5);
      r.group.forEach(watchTransport);
      const u = r.group[0];
      u.stack = buyIn;
      await seat(u);
    });
    await verifyPopulation();
    const fresh = rooms.slice(offset);
    const stats = await profile(
      Array.from({ length: 6 }, (_, i) => fresh.map(r => r.group[i]).filter(Boolean)).flat()
    );
    ramp.push({
      tables: n,
      sockets: clients.length,
      fundedSeats: n,
      spectators: clients.length - n,
      stats,
    });
    console.log('Tier', clients.length, 'sockets', n, 'funded tables', Array.from(edges));
  }
  check(clients.length === p.sockets && rooms.length === p.tables, 'Tier size');
  await stable();
  const start = Date.now();
  check(start - started < 15 * minute, 'Ramp duration limit');
  // One synchronized deal across the entire population before the sustained
  // rotation. No seat is driven by the action clock during a passing run.
  await parallel(rooms, 12, prepare);
  check(
    rooms.every(r => r.game.deadline > Date.now() + 15000),
    'Insufficient funded overlap'
  );
  console.log(
    'Simultaneous two-player deals',
    rooms.length,
    'funded seats',
    2 * rooms.length,
    'spectators',
    clients.length - 2 * rooms.length
  );
  await parallel(rooms, 16, settle);
  let round = 1;
  while (true) {
    await verifyPopulation();
    await health();
    await reconnect(rooms[round % rooms.length].group[round % 2 === 0 ? 0 : 4]);
    if (round % 3 === 0) await parallel(clients, 8, refresh);
    if (round % 4 === 0) await profile(rooms.map((r, i) => r.group[(i + round) % 5]));
    const timings = summarize(samples);
    console.log(
      'Checked interval',
      JSON.stringify({
        id,
        round,
        location,
        hands: payouts,
        seconds: (Date.now() - start) / 1000,
        estimatedUSD: budget(role, usage),
        payout: timings.payout,
        reconnect: timings.reconnect,
      })
    );
    check(
      timings.payout.p95 <= 1500 && timings.reconnect.p95 <= 3000,
      'Payout or reconnect latency'
    );
    const due = start + round * interval;
    if (due >= start + p.duration) break;
    await until(due);
    check(Date.now() - due < minute, 'Missed workload interval');
    await health();
    await stable();
    await parallel(rooms, 6, async r => {
      await prepare(r);
      await settle(r);
    });
    round++;
  }
  await until(start + p.duration);
  await health();
  await verifyPopulation();
  const end = Date.now();
  await parallel(rooms, 6, async r => {
    const [a, b] = r.group;
    await stand(a);
    const wallets = await Promise.all([a, b].map(u => api('wallet/balance', u)));
    check(
      wallets.every(w => w.pending === 0) &&
        wallets[0].balance === initialBalance + a.stack - buyIn &&
        wallets[1].balance === initialBalance + b.net &&
        wallets[0].balance + wallets[1].balance === 2 * initialBalance,
      'Wallet conservation'
    );
    walletChecks += 2;
  });
  safe();
  return {
    id,
    sha,
    run,
    location,
    start,
    end,
    ramp,
    maxPulseGapMs,
    sockets: p.sockets,
    fundedTables: p.tables,
    fundedSeats: p.tables,
    peakFundedSeats: p.tables * 2,
    spectators: p.sockets - p.tables,
    hands: rooms.reduce((n, r) => n + r.scripted.size, 0),
    payouts,
    walletChecks,
  };
}
async function main() {
  check(/^(load-[1-5]|probe-[1-4])$/.test(id) && /^[0-9a-f]{64}$/.test(sha) && run, 'Invalid run');
  const trace = await fetch(origin + '/cdn-cgi/trace', {
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  const country = (await trace.text()).match(/^loc=([A-Z]{2})/m)?.[1] ?? 'unknown';
  const location = { country, runner: process.env.RUNNER_OS ?? 'local' };
  if (process.env.GITHUB_ACTIONS) check(country !== 'unknown', 'Runner country unavailable');
  console.log('Staging only', id, sha, location, 'modeled USD limit', p.maxUSD);
  await peers();
  safe();
  const watch = setInterval(peers, 120000);
  const timer = setInterval(pulse, 25000);
  let result;
  try {
    result = await exercise(location);
  } finally {
    clearInterval(timer);
    clearInterval(watch);
    clients.forEach(u => {
      u.onLoss = undefined;
    });
    await Promise.all([...restoring]);
    console.log('Socket losses', JSON.stringify(losses));
    console.log('Join recovery', JSON.stringify(joinRecovery));
    // Best effort for every participant, including partially acknowledged joins.
    await parallel(clients, 10, async u => {
      if (u.seated || u.pendingJoin) {
        try {
          await api('tables/' + u.room.id + '/leave', u, {});
        } catch {}
      }
      if (u.ws) {
        u.ws.expectedClose = true;
        u.ws.close();
      }
      try {
        await api('auth/logout', u, {});
        logouts++;
      } catch {}
    });
  }
  check(logouts === clients.length, 'Incomplete session cleanup');
  location.edges = Array.from(edges);
  safe();
  const report = {
    ...result,
    losses,
    recovered,
    transportSignals,
    goingAwayRecovered,
    joinRecovery,
    unplannedCloses: lossCount(losses),
    uninterruptedFloor: p.sockets - lossCount(losses),
    timings: summarize(samples),
    usage,
    logouts,
    estimatedUSD: budget(role, usage),
  };
  verifyRecovery(p, report);
  writeFileSync(id + '.json', JSON.stringify(report));
  console.log(
    'PASS paid seats, privacy, payouts, wallet and session checks',
    JSON.stringify(report)
  );
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    stop = 'Release interrupted';
  });
main().catch(e => {
  console.error(
    'Endurance check failed',
    id,
    clients.length,
    String(e.message)
      .replace(/[^a-zA-Z0-9 .]/g, ' ')
      .slice(0, 90)
  );
  process.exitCode = 1;
});
