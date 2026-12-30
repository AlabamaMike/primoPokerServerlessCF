const assert = require('node:assert/strict');

module.exports = async function checkOmaha({ api, spec, a, b, tableId, commitment }) {
  const get = async u => (await api('players/me/hands?tableId=' + tableId, u.token)).history[0];
  const hand = await get(a);
  assert.deepEqual(hand, await get(b));
  assert.deepEqual(hand.showdown, []);
  assert.doesNotMatch(JSON.stringify(hand), /digests|openings|_proof|envelope|sealed|holeCards|decisionMs|replayCards/);
  const base = 'games/' + hand.gameId + '/';
  const path = base + 'replay',
    eq = base + 'equity?decision=';
  for (const name of ['replay', 'equity']) {
    const route = spec.paths['/api/games/{gameId}/' + name].get;
    assert(route.responses[200] && route.responses[401] && route.responses[404]);
    await api(base + name, null, null, 204, 'OPTIONS');
    await api(base + name, null, null, 401);
  }
  await api('games/invalid/replay', a.token, null, 400);
  await api('games/' + crypto.randomUUID() + '/replay', a.token, null, 404);
  const [one, two] = await Promise.all([api(path, a.token), api(path, b.token)]);
  const {verifyHand} = await import('./verify-hand.mjs');
  assert.equal(hand.dealCommitment,commitment);
  for(const view of [one,two]){
    assert.deepEqual(await verifyHand(view,commitment),{status:'verified',visibleCards:9,pot:108});
    assert.deepEqual(view.fairness.openings.map(o=>o.index),[view.seats.findIndex(p=>p.id===view.hero.playerId),2,3,4]);
  }
  assert(!JSON.stringify(one).includes(two.fairness.openings[0].salt));
  for(const change of [v=>v.hero.cards=two.hero.cards,v=>v.actions[0].chips++,v=>v.fairness.digests[5]='0'.repeat(64)]){
    const v=structuredClone(one);
    change(v);
    assert.equal((await verifyHand(v,commitment)).status,'mismatch');
  }
  console.log('PASS independent Omaha verification, refunds, tampering and folded card privacy');
  for (const [user, view] of [
    [a, one],
    [b, two],
  ]) {
    assert.equal(view.hero.source, 'private');
    assert.equal(view.hero.playerId, user.id);
    assert.equal(view.hero.cards.length, 4);
    assert.deepEqual(view.settlement.showdown, []);
    assert.deepEqual(view.settlement.pots, hand.pots);
    assert.equal(view.settlement.pot, 108);
    assert.deepEqual(view.settlement.refunds, [{ playerId: a.id, amount: 8 }]);
    assert.deepEqual(view.settlement.winners, [{ playerId: a.id, amount: 108 }]);
    assert(view.settlement.players.every(p => p.paid === 54));
    assert.equal(view.actions.length, 12);
    assert(!view.truncated);
    assert.doesNotMatch(
      JSON.stringify(view),
      /decisionMs|deck|envelope|sealed|holeCards|replayCards/
    );
    assert.deepEqual(
      view.actions.map(x => x.board.length),
      [0, 0, 3, 3, 3, 3, 4, 4, 4, 5, 5, 5]
    );
    assert.deepEqual(
      view.actions.map(x => x.potBefore),
      [3, 8, 12, 12, 18, 36, 48, 58, 88, 108, 108, 116]
    );
    assert.deepEqual(
      view.seats.map(s => s.openingStack),
      [200, 200]
    );
  }
  const all = [...one.hero.cards, ...two.hero.cards, ...hand.communityCards];
  assert.equal(new Set(all.map(c => c.suit + c.rank)).size, 13);
  assert.deepEqual(one.decisions, [0, 3, 5, 7, 10]);
  assert.equal(one.hero.netChips, 54);
  assert.equal(two.hero.netChips, -54);
  const fold = two.actions.at(-1);
  assert.equal(fold.callCost, 8);
  assert.equal(fold.stackBefore, 146);
  assert.equal(fold.callPrice, 8 / 124);
  const first = await api(eq + '0', a.token);
  assert.deepEqual(first, await api(eq + '0', a.token));
  assert.deepEqual(first.board, []);
  const last = await api(eq + '11', b.token);
  assert.deepEqual(last.board, hand.communityCards);
  for (const sample of [first, last]) {
    assert.equal(sample.method, 'monte_carlo');
    assert.equal(sample.trials, 1024);
    assert.equal(sample.wins + sample.ties + sample.losses, sample.trials);
    assert(sample.equity >= 0 && sample.equity <= 1);
  }
  for (const param of ['0', '-1', '01', '12', '1&decision=1', '1&cards=AA', ''])
    await api(eq + param, b.token, null, 400);
  await api(path + '?playerId=' + a.id, b.token, null, 400);
  console.log(
    'PASS private Omaha replay for both seats, folded cards, street pots, decision prices and repeatable equity'
  );
};
