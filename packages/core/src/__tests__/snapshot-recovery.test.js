const { StateSynchronizer, ConflictResolutionStrategy } = require('../state-synchronizer');
const { ErrorRecoveryManager } = require('../error-recovery/error-recovery-manager');
const {
  CircuitBreakerMetricsCollector: Metrics,
} = require('../error-recovery/metrics/circuit-breaker-metrics-collector');
const { CircuitBreaker } = require('../error-recovery/circuit-breaker');
const { DeckManager, BettingEngine, PokerGame } = require('../index');
const { GameType, PlayerStatus } = require('@primo-poker/shared');
test('deltas remove departed players, include joins, and update existing balances', async () => {
  const s = new StateSynchronizer({ maxDeltaHistorySize: 1, maxHistorySize: 2 });
  const first = await s.createSnapshot(
    { pot: 1, obsolete: true },
    new Map([
      ['a', { id: 'a', chips: 5 }],
      ['b', { id: 'b', chips: 10 }],
    ])
  );
  const next = await s.createSnapshot(
    { pot: 3 },
    new Map([
      ['a', { id: 'a', chips: 3 }],
      ['c', { id: 'c', chips: 2 }],
    ])
  );
  const delta = await s.generateDelta(first, next);
  const replay = await s.applyDelta(first, delta);
  expect(replay.playerStates).toEqual(next.playerStates);
  expect(replay.gameState.pot).toBe(3);
  expect(first.playerStates.has('b')).toBe(true);
  expect(await s.validateState(next)).toBe(true);
  for (const changes of [
    { hash: 'wrong' },
    { playerStates: {} },
    { playerStates: new Map([['a', {}]]) },
    { playerStates: new Map([['b', { id: 'b', chips: -1 }]]) },
  ]) {
    expect(await s.validateState({ ...next, ...changes })).toBe(false);
  }
  expect(await s.validateState(null)).toBe(false);
  const latest = await s.createSnapshot({ pot: 4 }, next.playerStates);
  await s.generateDelta(next, latest);
  expect((await s.syncState(first.version, latest)).type).toBe('snapshot');
  expect(await s.getStateAtVersion(999, [next])).toBeNull();
  expect(await s.getStateAtVersion(999)).toBeNull();
  expect((await s.recoverState(999, 'bad', latest)).success).toBe(false);
  await expect(s.compressDeltas([])).rejects.toThrow();
  const partial = await s.applyDelta(first, {
    ...delta,
    changes: [{ path: 'playerStates.new.id', newValue: 'new' }],
  });
  expect(partial.playerStates.get('new')).toEqual({ id: 'new' });
});
test('a dealer action, explicit authority and unrecognized policy', async () => {
  const s = new StateSynchronizer();
  const actions = ['a', 'b', 'c'].map((playerId, i) => ({
    playerId,
    timestamp: i === 0 ? 10 : 12,
    action: 'call',
    ...(i === 1 ? { authorityLevel: 1 } : {}),
  }));
  const state = await s.createSnapshot(
    { pot: 1 },
    new Map(
      actions.map(a => [a.playerId, { id: a.playerId, isDealer: a.playerId === 'a', chips: 1 }])
    )
  );
  expect(await s.detectConflicts(actions, state)).toEqual(expect.any(Array));
  expect(await s.resolveConflicts(actions, 'other')).toEqual(actions);
  const resolved = await s.resolveConflicts(actions, ConflictResolutionStrategy.AUTHORITY_BASED);
  expect(resolved[0].playerId).toBe('a');
});
test('conflict resolution keeps server fields and merges nested timestamps', () => {
  const m = new ErrorRecoveryManager();
  const localState = {
    pot: 9,
    nested: { v: 1 },
    list: [1],
    at: new Date(2),
    version: 3,
    timestamp: 0,
    extra: null,
  };
  const remoteState = {
    pot: 5,
    nested: { v: 2 },
    list: [2],
    at: new Date(1),
    version: 1,
    timestamp: 0,
    extra: { id: 1 },
    newField: 'joined',
  };
  const conflict = {
    field: 'gameState',
    localState,
    remoteState,
    conflictType: 'concurrent-update',
  };
  expect(m.handleStateConflict(conflict).resolvedState).toEqual({
    ...remoteState,
    version: 3,
    at: new Date(2),
  });
  expect(
    m.handleStateConflict({ ...conflict, conflictType: 'invalid-state-transition' }).requiresAdmin
  ).toBe(true);
  expect(m.getCircuitBreakerMetrics('unregistered')).toBeNull();
});
test('empty aggregation windows, custom series retention and disabled thresholds', async () => {
  jest.useFakeTimers();
  try {
    const config = {
      failureThreshold: 3,
      resetTimeout: 2000,
      halfOpenLimit: 1,
      monitoringPeriod: 30000,
    };
    for (const key of Object.keys(config))
      expect(() => Metrics.validateConfiguration({ ...config, [key]: 0 })).toThrow(key);
    const cb = new CircuitBreaker('test', config);
    const metrics = new Metrics(cb, {
      aggregationIntervals: {},
      alertThresholds: {},
      retentionPeriod: 2000,
    });
    metrics.checkAlertThresholds();
    expect(metrics.getAlerts()).toEqual([]);
    expect(metrics.getTimeSeries('custom')).toEqual([]);
    metrics.addTimeSeriesDataPoint('custom', { timestamp: 0, value: 1 });
    expect(metrics.getTimeSeries('custom')).toHaveLength(1);
    expect(metrics.getAggregations('hour')).toEqual([]);
    expect(metrics.getLatestAggregation('hour')).toMatchObject({
      period: 'hour',
      totalRequests: 0,
    });
    await cb.execute(async () => 1);
    jest.setSystemTime(Date.now() + 3000);
    metrics.cleanupOldData();
    expect(metrics.getTimeSeries('custom')).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});
test('deck codec handles all ranks and rejects malformed cards', () => {
  for (const card of new DeckManager().getDeckState()) {
    expect(DeckManager.isValidCard(card)).toBe(true);
    expect(DeckManager.stringToCard(DeckManager.cardToString(card))).toEqual(card);
  }
  for (const invalid of ['x', 'XH', 'AX'])
    expect(() => DeckManager.stringToCard(invalid)).toThrow();
  expect(DeckManager.isValidCard({})).toBe(false);
  expect(new BettingEngine().postBlinds(new Map(), 0).pot).toBe(0);
});
test('draw capacity follows the configured variant', async () => {
  const seats = n =>
    Array.from({ length: n }, (_, i) => ({
      id: String(i),
      status: PlayerStatus.ACTIVE,
      chipCount: 100,
    }));
  const config = { id: 't', smallBlind: 1, bigBlind: 2 };
  expect(() => new PokerGame(config, seats(1))).toThrow();
  for (const gameType of [GameType.OMAHA, GameType.OMAHA_HI_LO]) {
    await expect(new PokerGame({ ...config, gameType }, seats(14)).dealCards()).rejects.toThrow(
      /Insufficient/
    );
  }
  for (const gameType of [GameType.SEVEN_CARD_STUD, GameType.SEVEN_CARD_STUD_HI_LO, undefined]) {
    const g = new PokerGame({ ...config, gameType }, seats(2));
    await g.dealCards();
    expect(g.getGameState().pot).toBe(3);
  }
});

test('a tied board sends the odd chip to the next live seat after the button', async () => {
  const { RandomUtils } = require('@primo-poker/shared');
  // Six pocket cards, then three streets with one burn each.
  const order = '2C 3D 4S 5C 6D 7S 8C AH KH QH 9D JH 2S 10H'
    .split(' ')
    .map(card => DeckManager.stringToCard(card));
  const shuffle = jest.spyOn(RandomUtils, 'shuffleArray').mockReturnValueOnce(order.reverse());
  try {
    const players = ['button', 'small', 'big'].map(id => ({
      id,
      chipCount: 100,
      status: PlayerStatus.ACTIVE,
    }));
    const g = new PokerGame(
      { id: 't', gameType: GameType.TEXAS_HOLDEM, smallBlind: 5, bigBlind: 10 },
      players,
      0
    );
    await g.dealCards();
    for (const amount of [10, 0, 0, 0, 0, 0, 0, 0, 0]) {
      expect((await g.processBet(g.getGameState().activePlayerId, amount)).success).toBe(true);
    }
    expect(g.getGameState().pot).toBe(25);
    await g.evaluateShowdown();
    expect(players.map(p => p.chipCount)).toEqual([102, 95, 103]);
  } finally {
    shuffle.mockRestore();
  }
});
