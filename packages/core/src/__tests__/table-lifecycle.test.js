const { TableManager, SecurePokerGame, SecureDeckManager, DeckUtils } = require('../index');
const { GamePhase, GameType, PlayerStatus } = require('@primo-poker/shared');
const {
  getNextPhase,
  getAllowedActions,
  safeGetPhaseDescription,
} = require('../utils/game-phase-handler');
const { StatisticsCollector } = require('../statistics-collector');
const config = {
  id: 't',
  maxPlayers: 3,
  bigBlind: 10,
  smallBlind: 5,
  minBuyIn: 100,
  maxBuyIn: 500,
  gameType: GameType.TEXAS_HOLDEM,
};
afterEach(() => jest.restoreAllMocks());
function rng() {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { type, data, gameId } = JSON.parse(init.body);
    switch (type) {
      case 'commit_deck':
        return Response.json({ success: true, data: { commitment: { gameId } } });
      case 'shuffle':
        return Response.json({
          success: true,
          data: {
            shuffledDeck: data.deck.slice().reverse(),
            proof: { entropyUsed: 512, algorithm: 'fixture' },
          },
        });
      case 'reveal_deck':
        return Response.json({
          success: true,
          data: {
            reveal: {
              revealProof: { commitmentVerified: true, shuffleVerified: true, deckIntegrity: true },
            },
          },
        });
      default:
        throw Error(type);
    }
  });
}
test('table lifecycle, full, duplicate and missing seats, button movement and cleanup', async () => {
  const manager = new TableManager();
  expect(await manager.joinTable('t', 'a')).toMatchObject({ success: false });
  await expect(manager.leaveTable('t', 'a')).rejects.toThrow();
  await expect(manager.updateTableState('t', {})).rejects.toThrow();
  const table = await manager.createTable(config);
  await manager.moveDealer('t');
  expect(await manager.joinTable('t', 'a')).toMatchObject({ success: true });
  expect(await manager.joinTable('t', 'a')).toMatchObject({ success: false });
  await expect(manager.leaveTable('t', 'b')).rejects.toThrow();
  await manager.joinTable('t', 'b');
  expect(table.gameState.phase).toBe(GamePhase.PRE_FLOP);
  expect(table.players.get(table.gameState.dealerId).position.isButton).toBe(true);
  const first = table.players.get('a').position.isButton;
  await manager.moveDealer('t');
  expect(table.players.get('a').position.isButton).toBe(!first);
  await manager.joinTable('t', 'c');
  await manager.moveDealer('t');
  expect([...table.players.values()].filter(p => p.position.isButton)).toHaveLength(1);
  await expect(manager.joinTable('t', 'd')).rejects.toThrow();
  await manager.updateTableState('t', { ...table.gameState, pot: 44 });
  expect((await manager.getTable('t')).gameState.pot).toBe(44);
  expect(await manager.getTablesByPlayer('a')).toHaveLength(1);
  expect(await manager.getActiveTables()).toHaveLength(1);
  for (const id of ['a', 'b', 'c']) await manager.leaveTable('t', id);
  expect(await manager.getTable('t')).toBeNull();
  const empty = await manager.createTable(config);
  empty.lastActivity = new Date(0);
  await manager.cleanupInactiveTables();
  expect(await manager.getActiveTables()).toHaveLength(0);
});
test('phase transitions and available moves agree', () => {
  const phases = ['WAITING', 'PRE_FLOP', 'FLOP', 'TURN', 'RIVER', 'SHOWDOWN', 'FINISHED'].map(
    k => GamePhase[k]
  );
  phases.forEach((p, i) => {
    expect(getNextPhase(p)).toBe(phases[i + 1] ?? null);
    expect(getAllowedActions(p).includes('fold')).toBe(i > 0 && i < 5);
    expect(safeGetPhaseDescription(p)).not.toMatch(/Unknown/);
  });
  expect(safeGetPhaseDescription('missing')).toMatch(/Unknown/);
});
test('commitment, tournament validation and round-robin dealing', async () => {
  rng();
  const manager = new SecureDeckManager('t', 'https://rng.test');
  const deck = await manager.createDeck();
  expect((await manager.validateForTournament(deck)).isValid).toBe(false);
  const committed = await manager.commitDeck(deck, 'g');
  await expect(manager.commitDeck(committed, 'g')).rejects.toThrow(/already/);
  const shuffled = await manager.shuffleDeck(committed, 'g');
  expect((await manager.validateForTournament(shuffled)).isValid).toBe(true);
  expect(JSON.parse(manager.exportDeckData(shuffled)).cardsRemaining).toBe(52);
  const result = await manager.dealHoleCards(shuffled, 3);
  expect(result.playerHands[0]).toEqual([shuffled.cards[0], shuffled.cards[3]]);
  expect(manager.getDeckStatus(result.deck)).toMatchObject({ dealCount: 6, shuffleCount: 1 });
  expect(DeckUtils.verifyCardUniqueness(deck.cards).isValid).toBe(true);
  const same = [deck.cards[0], deck.cards[0]];
  expect(DeckUtils.verifyCardUniqueness(same).isValid).toBe(false);
  expect(DeckUtils.calculateCardProbability([deck.cards[0]], deck.cards)).toBe(1 / 52);
  expect(DeckUtils.calculateCardProbability([], [])).toBe(0);
  expect(DeckUtils.parseCards(DeckUtils.formatCards(deck.cards))).toEqual(deck.cards);
  expect(() => DeckUtils.parseCards('Ax')).toThrow(/suit/);
});
test('invalid deals and unavailable RNG produce no valid commitment', async () => {
  const service = rng();
  const m = new SecureDeckManager('t', 'https://rng.test');
  const d = await m.createDeck(),
    empty = { ...d, cards: [] };
  for (const task of [
    () => m.burnCard(empty, 'turn'),
    () => m.shuffleDeck(empty, 'g'),
    () => m.dealCards(empty, 1),
    () => m.dealCards(d, 0),
    () => m.dealHoleCards(d, 1),
    () => m.dealHoleCards(d, 11),
    () => m.dealHoleCards(empty, 2),
    () => m.dealCommunityCards(d, 'other'),
  ])
    await expect(task()).rejects.toThrow();
  expect(await m.verifyDeckIntegrity({ ...d, cards: [{}] })).toBe(false);
  service.mockImplementation(async () => Response.json({ success: false, error: 'test' }));
  await expect(m.commitDeck(d, 'g')).rejects.toThrow(/test/);
  await expect(m.shuffleDeck(d, 'g')).rejects.toThrow(/test/);
  expect(await m.verifyDeckIntegrity({ ...d, commitment: {} })).toBe(false);
  service.mockImplementation(async () => new Response(null, { status: 503 }));
  expect(await m.verifyDeckIntegrity({ ...d, commitment: {} })).toBe(false);
});
function secure() {
  return new SecurePokerGame(
    config,
    ['a', 'b'].map(id => ({ id, status: PlayerStatus.ACTIVE, chipCount: 100 })),
    'https://rng.test'
  );
}
test('secure table completes all streets and records awards and invalid actions', async () => {
  rng();
  const g = secure();
  expect((await g.exportGameData()).deckVerification).toBe(false);
  await g.dealCards();
  await expect(g.dealCards()).rejects.toThrow();
  expect((await g.processBet('missing', 10)).success).toBe(false);
  for (const amount of [5, 0, 0, 0, 0, 0, 0, 0]) {
    const result = await g.processBet(g.getGameState().activePlayerId, amount);
    expect(result.success).toBe(true);
  }
  const { winners } = await g.evaluateShowdown();
  expect(winners.reduce((sum, w) => sum + w.winAmount, 0)).toBe(20);
  const exported = await g.exportGameData();
  expect(exported.deckVerification).toBe(true);
  expect(exported.auditTrail.map(a => a.operation)).toEqual(
    expect.arrayContaining([
      'initialize_game',
      'post_blinds',
      'bet_error',
      'deal_flop',
      'deal_turn',
      'deal_river',
      'showdown',
    ])
  );
});
test('service errors are audited', async () => {
  rng().mockRejectedValue(new Error('offline'));
  const g = secure();
  await expect(g.dealCards()).rejects.toThrow('offline');
  expect(g.getAuditTrail().at(-1).operation).toBe('deal_cards_error');
});
test('statistics resumes sessions, accounts for folded money, and removes ended sessions', async () => {
  const sessions = {
    findActiveSession: jest.fn().mockResolvedValueOnce({ id: 'old' }),
    create: jest.fn(async s => ({ ...s, id: s.playerId })),
    findById: jest.fn(async id =>
      id === 'missing'
        ? null
        : {
            handsPlayed: 0,
            handsWon: 0,
            netResult: 0,
            biggestPotWon: 0,
            lowestChipCount: 100,
            peakChipCount: 100,
          }
    ),
    update: jest.fn(),
    endSession: jest.fn(),
  };
  const hands = { createBatch: jest.fn() };
  const c = new StatisticsCollector({ sessionRepository: sessions, handRepository: hands });
  const players = ['a', 'b', 'c', 'd', 'missing', 'gone'].map((id, i) => ({
    id,
    folded: i === 1,
    bet: i * 5,
    currentBet: 5,
    isAllIn: i === 0,
    chips: 90,
  }));
  for (const p of players.slice(0, -1)) await c.onPlayerJoinTable(p.id, 't', 100, 100);
  expect(c.getActiveSessionId('a')).toBe('old');
  await c.onHandComplete('h', { players, phase: 'showdown', currentBet: 10 }, new Map([['a', 30]]));
  expect(hands.createBatch.mock.calls[0][0]).toHaveLength(5);
  expect(sessions.update).toHaveBeenCalledWith(
    'old',
    expect.objectContaining({ handsWon: 1, netResult: 25 })
  );
  expect(sessions.update).toHaveBeenCalledWith(
    'b',
    expect.objectContaining({ handsWon: 0, netResult: -10 })
  );
  await c.onHandComplete('empty', { players: [] }, new Map());
  await c.onPlayerLeaveTable('a', 125);
  await c.onPlayerLeaveTable('a', 125);
  expect(sessions.endSession).toHaveBeenCalledTimes(1);
  expect(c.getActiveSessionId('a')).toBeUndefined();
});

test('secure action audit distinguishes raises, bets and folds', async () => {
  rng();
  const g = secure();
  await g.dealCards();
  for (const n of [15, 10, 15, 0])
    expect((await g.processBet(g.getGameState().activePlayerId, n)).success).toBe(true);
  expect(g.getGameState().phase).toBe(GamePhase.FINISHED);
  expect(
    g
      .getAuditTrail()
      .filter(a => a.operation === 'player_action')
      .map(a => a.details.action)
  ).toEqual(['raise', 'call', 'bet', 'fold']);
  const m = new SecureDeckManager('t', 'https://rng.test');
  const d = await m.createDeck();
  expect((await m.validateForTournament({ ...d, cards: [{}] })).isValid).toBe(false);
});
