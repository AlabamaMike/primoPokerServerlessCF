const {
  GameStateSyncOptimizer,
  BatchedStateSync,
  StateSyncOptimizer,
} = require('../state-sync-optimized');
const {
  OptimizedBettingEngine,
  FoldValidator,
  RaiseValidator,
} = require('../betting-engine-optimized');
const { PlayerAction: A } = require('@primo-poker/shared');
test('reconstruct a second client from diffs without changing the original snapshot', async () => {
  const producer = new StateSyncOptimizer(),
    consumer = new StateSyncOptimizer();
  const old = { player: { chips: 2, hand: null }, discard: 1, optional: {}, turn: 'a' };
  const next = { player: { chips: 1, hand: [] }, optional: null, turn: 'a', pot: 20 };
  expect((await producer.updateState('t', old)).fullState).toEqual(old);
  await consumer.updateState('t', old);
  const { diffs } = await producer.updateState('t', next);
  expect(consumer.reconstructState('t', 1, diffs)).toEqual(next);
  expect(consumer.getState('t')).toEqual(old);
  expect(
    consumer.reconstructState('t', 1, [{ op: 'add', path: ['new', 'seat'], value: 1 }]).new.seat
  ).toBe(1);
  expect(consumer.reconstructState('t', 1, [{ op: 'replace', path: [], value: next }])).toEqual(
    next
  );
  expect(() => producer.reconstructState('missing', 0, [])).toThrow();
  expect((await producer.updateState('t', next)).diffs).toEqual([]);
  const large = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [i, i]));
  expect((await producer.updateState('t', large)).fullState).toEqual(large);
  await producer.updateState('other', {});
  expect(producer.getVersionHistory('t')).toHaveLength(4);
  producer.clearOldVersions(1);
  expect(producer.getVersionHistory('t')).toHaveLength(1);
});
test('per-player views mask hole cards without modifying full state', async () => {
  const sync = new GameStateSyncOptimizer();
  const state = {
    pot: 1,
    players: [
      { id: 'a', hand: [1] },
      { id: 'b', hand: [2] },
      { id: 'c', hand: [3], folded: true },
      { id: 'd' },
    ],
    sidePots: [],
    pots: [],
  };
  expect((await sync.optimizeGameState(state)).playerDiffs.size).toBe(4);
  expect((await sync.optimizeGameState(state)).playerDiffs.size).toBe(0);
  const next = { ...state, pot: 5, sidePots: [3], players: [{ id: 'a', hand: [1], chips: 4 }] };
  const update = await sync.optimizeGameState(next);
  expect(update.playerDiffs.size).toBe(1);
  expect(update.potDiffs).toHaveLength(1);
  const delta = sync.calculateStateDelta(state, next);
  expect(delta.changed).toBe(true);
  expect(sync.calculateStateDelta(state, state).changed).toBe(false);
  expect(sync.mergeStateUpdate(state, sync.createMinimalUpdate(next, delta.changedFields))).toEqual(
    next
  );
  expect(sync.mergeStateUpdate(next, { players: [], pots: [] }).players).toEqual([]);
  expect(sync.getPlayerSpecificView(state, 'a').players.map(p => p.hand)).toEqual([
    [1],
    [{ rank: '?', suit: '?' }],
    null,
    undefined,
  ]);
  expect(sync.getPlayerSpecificView(state, 'a', true)).toEqual(state);
});
test('batch coalesces updates, flushes on time and cancels timers', () => {
  jest.useFakeTimers();
  try {
    const send = jest.fn(),
      batch = new BatchedStateSync(undefined, send);
    batch.flush();
    batch.queueUpdate('a', 1);
    batch.queueUpdate('a', 2);
    jest.advanceTimersByTime(100);
    expect(send.mock.calls[0][0].get('a')).toBe(2);
    batch.queueUpdate('b', 3);
    batch.flush();
    batch.queueUpdate('c', 4);
    batch.clear();
    batch.clear();
    jest.runOnlyPendingTimers();
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});
const player = { id: 'a', currentBet: 0, chips: 100 };
const context = { currentBet: 10, bigBlind: 10, phase: 'pre_flop' };
test.each([
  ['FOLD', 10, 0, 0],
  ['CHECK', 0, 0, 0],
  ['CALL', 10, 0, 10],
  ['BET', 0, 25, 25],
  ['RAISE', 10, 30, 30],
  ['ALL_IN', 10, 0, 100],
  ['ALL_IN', 200, 0, 100],
])('executes %s facing %i', (type, currentBet, amount, paid) => {
  const engine = new OptimizedBettingEngine();
  const move = { type: A[type], amount };
  const ctx = { ...context, currentBet };
  expect(engine.getAvailableActions(player, ctx)).toContain(move.type);
  expect(engine.validateAction(move, player, ctx).valid).toBe(true);
  const result = engine.executeAction(move, player, ctx);
  expect(result.potContribution).toBe(paid);
  expect(result.updatedGamePlayer.chips).toBe(100 - paid);
  expect(player.chips).toBe(100);
  engine.clearCache();
});
test.each([
  ['OTHER', 0, 0],
  ['CHECK', 10, 0],
  ['CALL', 0, 0],
  ['CALL', 110, 0],
  ['BET', 0, 0],
  ['BET', 0, -1],
  ['BET', 10, 10],
  ['BET', 0, 1],
  ['BET', 0, 101],
  ['RAISE', 10, 0],
  ['RAISE', 10, -1],
  ['RAISE', 0, 20],
  ['RAISE', 10, 11],
  ['RAISE', 10, 110],
])('invalid %s facing %i for %i', (type, currentBet, amount) => {
  const e = new OptimizedBettingEngine(),
    move = { type: A[type], amount };
  expect(e.validateAction(move, player, { ...context, currentBet }).valid).toBe(false);
  expect(() => e.executeAction(move, player, { ...context, currentBet })).toThrow();
});
test('folded and empty seats, cached raises and pot consolidation', () => {
  const e = new OptimizedBettingEngine(),
    folded = { ...player, isFolded: true },
    empty = { ...player, chips: 0 };
  expect(e.getAvailableActions(folded, context)).toEqual([]);
  expect(e.getAvailableActions(empty, context)).toEqual([A.FOLD]);
  expect(e.getAvailableActions(empty, { ...context, currentBet: 0 })).toEqual([A.FOLD, A.CHECK]);
  expect(e.validateAction({ type: A.FOLD }, folded, context).valid).toBe(false);
  expect(new FoldValidator().validate({}, folded, context).valid).toBe(false);
  expect(e.validateAction({ type: A.ALL_IN }, empty, context).valid).toBe(false);
  const r = new RaiseValidator();
  for (let i = 0; i < 2; i++) expect(r.validate({ amount: 30 }, player, context).valid).toBe(true);
  r.clearCache();
  expect(e.calculatePots([], 20)[0].amount).toBe(20);
  const seats = [10, 20, 30, 30].map((totalBet, i) => ({
    id: String(i),
    totalBet,
    currentBet: totalBet,
    isFolded: i === 1,
  }));
  for (let i = 0; i < 2; i++)
    expect(e.calculatePots(seats, 0).map(p => p.amount)).toEqual([40, 50]);
});

test('cached decisions and pots survive capacity eviction', () => {
  const e = new OptimizedBettingEngine();
  for (let i = 0; i <= 5001; i++) {
    const seat = { ...player, id: String(i) };
    const result = e.validateAction({ type: A.RAISE, amount: 20 }, seat, context);
    if (!result.valid) throw result.error;
    if (i < 102) e.calculatePots([{ ...seat, currentBet: 10, totalBet: 10 }], 0);
  }
  expect(e.executeAction({ type: A.RAISE, amount: 20 }, player, context).potContribution).toBe(20);
  const s = new StateSyncOptimizer();
  s.clearOldVersions();
  expect(
    new GameStateSyncOptimizer().mergeStateUpdate({ players: [player] }, { pot: 5 }).players
  ).toEqual([player]);
});
