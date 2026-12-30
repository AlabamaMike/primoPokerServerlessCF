const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

module.exports = async function integrity({ staff, roles, register, request, config, cron, ops }) {
  const { admin, moderator, finance, auditor } = roles;
  const path = 'integrity/';
  const page = path + 'review';
  await staff(page, finance, null, 403);
  await staff(page, null, null, 401);
  await staff(path + 'scan', auditor, {}, 403);
  await staff(path + 'policy', moderator, {}, 403);
  await staff(path + 'policy', admin, { rules: { alertScore: 0 } }, 400);
  await staff(path + 'calibration', moderator, null, 403);
  const probe = await staff(path + 'calibration', admin);
  assert.deepEqual(probe, {
    controlHands: 1000,
    controlPlayers: 40,
    flaggedControls: 0,
    signals: ['action-timing', 'alternating-raises', 'directed-showdowns', 'paired-timing', 'rapid-folds', 'regular-timing'],
  });
  console.log(
    'PASS 1000 control hands, zero flags across 40 synthetic seats, six injected integrity signals detected'
  );
  const before = await staff(page, auditor);
  const { rules, revision } = before;
  const change = {
    revision,
    rules: { ...rules, alertScore: 65 },
    reason: 'Validate review priority',
  };
  const updated = await staff(path + 'policy', admin, change);
  assert.equal(updated.revision, revision + 1);
  try {
    await staff(path + 'policy', admin, change, 409);
    assert.equal((await staff(page, moderator)).rules.alertScore, 65);
  } finally {
    await staff(path + 'policy', admin, {
      rules,
      revision: updated.revision,
      reason: 'Restore staging settings',
    });
  }
  const people = await Promise.all([register(), register(), register()]);
  const { tableId } = await request('tables', people[0], {
    ...config,
    name: 'Integrity staging',
    maxPlayers: 3,
    maxBuyIn: 2000,
  });
  const table = 'tables/' + tableId;
  const join = u => request(table + '/join', u, { buyIn: 1000, password: config.password });
  const state = () => request(table + '?probe=' + crypto.randomUUID(), people[0]);
  let last;
  const next = async () => {
    for (let n = 0; n < 50; n++) {
      const s = await state();
      if (s.activePlayerId && s.gameState?.gameId && s.gameState.gameId !== last) {
        last = s.gameState.gameId;
        return s.activePlayerId;
      }
      await sleep(200);
    }
    throw Error('Missing integrity hand');
  };
  const move = async (action, amount, actor) => {
    const id = actor ?? (await state()).activePlayerId;
    const u = people.find(p => p.id === id);
    assert(u);
    await request(table + '/action', u, { action, amount });
  };
  const games = [];
  try {
    await join(people[0]);
    await join(people[1]);
    for (let i = 0; i < 3; i++) {
      const actor = await next();
      games.push(last);
      if (actor !== people[0].id) await move('call', undefined, actor);
      await move('raise', 24, people[0].id);
      await move('raise', 64, people[1].id);
      await move('fold', undefined, people[0].id);
    }
    const history = (await request('players/me/hands', people[0])).history;
    assert(history.length >= 3 && !JSON.stringify(history).includes('decisionMs'));
    const route = 'hands?id=' + games[0];
    const [hand] = await staff(route, auditor);
    const dispute = {gameId:games[0], commitment:'0'.repeat(64), message:'Please check the recorded payout'};
    await request('cases/hand-dispute', people[2], dispute, 404);
    await request('cases/hand-dispute', people[0], {...dispute, commitment:'oops'}, 400);
    const ticket = await request('cases/hand-dispute', people[0], dispute);
    const casePath = 'cases/' + ticket.id;
    const record = await staff(casePath, moderator);
    assert.equal(record.game, hand.gameId);
    assert.match(record.subject,/reported mismatch/);
    assert.match(hand.dealCommitment,/^[a-f0-9]{64}$/);
    assert.equal(hand.players.reduce((n,p)=>n+p.award-p.paid,0),0);
    await staff(casePath, moderator, {action:'claim',revision:1});
    await staff(casePath, moderator, {action:'note',revision:2,message:'Private settlement review'});
    await staff(casePath, moderator, {action:'resolve',revision:3,message:'Reviewed the recorded awards'});
    const closed = await request(casePath, people[0]);
    assert.equal(closed.state,'resolved');
    assert(!JSON.stringify(closed).includes('Private settlement review'));
    console.log('PASS hand dispute from dealt player through staff review and resolution, private notes protected');
    assert(hand.actions.some(a => Number.isInteger(a.decisionMs)));
    assert(!/holeCards|deck/.test(JSON.stringify(hand)));
    assert(!JSON.stringify(await staff(route, finance)).includes('decisionMs'));
    const report = await staff(path + 'scan?id=' + people[0].id, admin, {});
    const row = report.findings.find(x => x.playerId === people[0].id);
    assert(
      row.alert &&
        row.signals.some(
          x =>
            x.kind === 'large-folds' &&
            x.related === people[1].id &&
            x.examples.every(e => games.includes(e.game))
        )
    );
    assert(report.totals.timedDecisions >= 6);
    assert(report.totals.league > 0);
    console.log(
      'PASS detected repeated directed losses, private timing, thresholds, roles and league coverage'
    );
    console.log(
      'Integrity staging scan',
      JSON.stringify({ sampled: report.sampled, ...report.meter })
    );
    await join(people[2]);
    // Seat rotation gives the same pair the opening and closing positions
    // every third hand. Do not treat unrelated multi-way folds as transfers.
    let opener,
      repeats = 0;
    for (let i = 0; i < 10 && repeats < 3; i++) {
      const actor = await next();
      const n = (await state()).gameState.seats.length;
      if (n === 3) opener ??= actor;
      if (actor === opener) {
        await move('raise', 8, actor);
        await move('call');
        await move('raise', 24);
        await move('fold');
        await move('fold');
        repeats++;
      } else {
        await move('fold', undefined, actor);
        const s = await state();
        if (s.gameState.gameId === last && s.activePlayerId)
          await move('fold', undefined, s.activePlayerId);
      }
    }
    assert.equal(repeats, 3);
    if (cron) await cron();
    const board = await staff(
      path + (cron ? 'review' : 'scan') + '?id=' + opener,
      admin,
      cron ? null : {}
    );
    const suspects = board.findings.filter(x =>
      x.signals.some(s => s.kind === 'coordinated-raises')
    );
    assert.equal(suspects.length, 2);
    assert(suspects.every(x => x.score >= 60));
    assert(!JSON.stringify(board).includes('holeCards'));
    const replay = await staff(page + '?id=' + opener, moderator);
    assert.deepEqual(replay.findings, board.findings);
    await require('./integrity-browser.cjs')(ops, admin, opener, ticket.id);
    console.log('PASS coordinated betting evidence and deterministic risk scores');
  } finally {
    for (const u of people) await request(table + '/leave', u, {}).catch(() => {});
  }
  const wallets = await Promise.all(people.map(u => request('wallet/balance', u)));
  assert.equal(
    wallets.reduce((n, w) => n + w.balance, 0),
    30000
  );
  assert(wallets.every(w => w.pending === 0));
  console.log('PASS integrity review conserved 30000 chips without holds');
};
