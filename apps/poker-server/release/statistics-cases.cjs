const assert = require('node:assert/strict');

module.exports = async function playerStatistics({ api, extraUser, spec }) {
  const path = 'players/me/statistics/advanced';
  const route = spec.paths['/api/' + path].get;
  assert(route.responses[200] && route.responses[202] && route.responses[401]);
  const [a, b] = await Promise.all([extraUser(), extraUser()]);
  const read = (user, query = '') => api(path + query, user.token);
  await api(path, null, null, 401);
  await api(path, null, null, 204, 'OPTIONS');
  await api('profiles/me', b.token, { isPublic: true }, 200, 'PUT');
  await api('players/' + b.id + '/statistics/advanced', a.token, null, 404);
  for (const field of [
    'days=0',
    'days=91',
    'days=2&days=3',
    'playerId=' + b.id,
    'startDate=2025-02-30',
    'format=all',
    'scope=public',
    'interval=hour',
  ]) {
    assert.equal(
      (await api(path + '?' + field, a.token, null, 400)).code,
      'INVALID_STATISTICS_QUERY'
    );
  }
  const empty = await read(b);
  assert.equal(empty.summary.handsWonPercent, null);
  assert.equal(empty.summary.vpip, null);
  assert.equal(empty.summary.aggressionFactor, null);
  assert.equal(empty.trends.length, 30);
  assert.deepEqual(empty.positions, []);
  const { tableId } = await api('tables', a.token, {
    name: 'Stats ' + crypto.randomUUID().slice(0, 8),
    gameType: 'omaha',
    gameFormat: 'cash',
    bettingStructure: 'no_limit',
    maxPlayers: 2,
    minBuyIn: 20,
    maxBuyIn: 500,
    smallBlind: 1,
    bigBlind: 2,
    timeBank: 90,
    isPrivate: true,
  });
  const table = 'tables/' + tableId,
    move = (u, action, amount) => api(table + '/action', u.token, { action, amount });
  const seated = [];
  let commitment;
  try {
    for (const player of [a, b]) {
      await api(table + '/join', player.token, { buyIn: 200 });
      seated.push(player);
    }
    assert.equal((await read(b)).summary.handsPlayed, 0);
    const live = await api(table, a.token);
    commitment = live.gameState.dealCommitment;
    assert.match(commitment,/^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(live), /replayCards|sealed|envelope/);
    await api('games/' + live.gameState.gameId + '/replay', a.token, null, 404);
    // Both contribute 6+18+30. The river bet is returned uncalled.
    await move(a, 'raise', 5);
    await move(b, 'call');
    await move(b, 'check');
    await move(a, 'bet', 6);
    await move(b, 'raise', 18);
    await move(a, 'call');
    await move(b, 'bet', 10);
    await move(a, 'raise', 30);
    await move(b, 'call');
    await move(b, 'check');
    await move(a, 'bet', 8);
    await move(b, 'fold');
  } finally {
    await Promise.all(seated.map(u => api(table + '/leave', u.token, {})));
  }
  await require('./replay-cases.cjs')({api,spec,a,b,tableId,commitment});
  const filter = '?format=cash&gameType=omaha&days=7';
  const r = await read(a, filter);
  assert.deepEqual(await read(a, filter), r);
  const s = r.summary;
  assert.equal(s.handsPlayed, 1);
  assert.equal(s.trackedHands, 1);
  assert.equal(s.handsWonPercent, 100);
  assert.equal(s.vpip, 100);
  assert.equal(s.pfr, 100);
  assert.equal(s.netChips, 54);
  assert.equal(s.bigBlindsPer100, 2700);
  assert.equal(s.bets, 2);
  assert.equal(s.raises, 1);
  assert.equal(s.calls, 1);
  assert.equal(s.aggressionFactor, 3);
  assert.equal(s.aggressionFrequency, 75);
  assert.equal(s.flopsSeen, 1);
  assert.equal(s.wentToShowdown, 0);
  assert.equal(s.wonAtShowdown, null);
  assert.equal(r.positions[0].position, 'BTN/SB');
  assert.deepEqual(
    r.streets.map(x => [x.street, x.bets, x.raises, x.calls]),
    [
      ['flop', 1, 0, 1],
      ['turn', 0, 1, 0],
      ['river', 1, 0, 0],
    ]
  );
  assert.equal(r.trends.length, 7);
  assert.equal(r.trends.at(-1).cumulativeNetChips, 54);
  const other = await read(b, '?interval=week&days=90');
  assert.equal(other.summary.handsWonPercent, 0);
  assert.equal(other.summary.vpip, 100);
  assert.equal(other.summary.pfr, 0);
  assert.equal(other.summary.aggressionFactor, 2);
  assert.equal(other.summary.aggressionFrequency, 50);
  assert.equal(other.positions[0].position, 'BB');
  assert.equal(other.summary.netChips, -54);
  assert.equal(other.trends.at(-1).cumulativeNetBigBlinds, -27);
  assert.equal((await read(b, '?interval=month&days=90')).summary.netChips, -54);
  for (const query of ['?gameType=texas_holdem', '?format=tournament', '?scope=club'])
    assert.deepEqual((await read(b, query)).summary, empty.summary);
  assert(!JSON.stringify(r).includes(b.id));
  assert(!/decisionMs|gameId|showdownWinsPercent|tableId|holeCards|clubId/.test(JSON.stringify(r)));
  assert.equal((await api('wallet/balance', a.token)).balance, 10054);
  assert.equal((await api('wallet/balance', b.token)).balance, 9946);
  const legacy = (await api('players/' + b.id + '/statistics', a.token)).statistics[0];
  assert(!legacy.aggressionFactor && !legacy.trends && !legacy.positions);
  console.log(
    'PASS private Omaha report, VPIP, PFR, aggression by street, positions, trends, privacy and settled wallets'
  );
};
