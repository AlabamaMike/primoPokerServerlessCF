import { engine, action, seats, validate } from './betting-fixtures';
import { GamePhase, PlayerStatus } from '@primo-poker/shared';
import type { BettingAction } from '@primo-poker/core';

describe('action validation', () => {
  const cases: [BettingAction['type'], number, number, boolean][] = [
    ['fold', 0, 10, true],
    ['check', 0, 0, true],
    ['check', 0, 10, false],
    ['call', 10, 10, true],
    ['call', 10, 0, false],
    ['bet', 10, 0, true],
    ['bet', 9, 0, false],
    ['bet', 10, 5, false],
    ['bet', 501, 0, false],
    ['raise', 20, 10, true],
    ['raise', 19, 10, false],
    ['raise', 501, 10, false],
    ['raise', 20, 0, false],
    ['all-in', 500, 10, true],
  ];
  test.each(cases)('%s %i facing %i is valid = %s', (type, amount, bet, valid) => {
    expect(validate(seats(0, bet), action(type, amount), bet).isValid).toBe(valid);
  });
  test('short call commits exactly the remaining stack', () => {
    const players = seats(0, 310);
    players.get('0')!.chips = 90;
    expect(validate(players, action('call', 310), 310)).toEqual({
      isValid: true,
      correctedAmount: 90,
    });
    const result = engine.processAction(action('call', 310), players, 310);
    expect(result.newPot).toBe(400);
    expect(result.updatedPlayers.get('0')).toMatchObject({
      status: PlayerStatus.ALL_IN,
      chips: 0,
      currentBet: 90,
    });
  });
  test('empty stacks may fold but cannot call', () => {
    const players = seats(500, 500);
    expect(validate(players, action('call')).error).toMatch(/no chips/);
    expect(validate(players, action('fold')).isValid).toBe(true);
  });
  test('invalid seats and actions return errors', () => {
    const players = seats(0, 10);
    expect(() => engine.getBettingRules('gone', players, 10, GamePhase.FLOP)).toThrow(
      'Player not found'
    );
    expect(validate(players, action('invalid' as BettingAction['type'])).error).toBe(
      'Invalid action type'
    );
  });
});
describe('pot layers', () => {
  test.each([
    [
      [50, 100, 100],
      [150, 100],
    ],
    [
      [25, 50, 100, 100],
      [100, 75, 100],
    ],
    [[40, 40], [80]],
    [[0, 0], []],
  ])('combines equal contributions %j', (bets, expected) => {
    const pots = engine.calculateSidePots(seats(...bets));
    expect(pots.map(p => p.amount)).toEqual(expected);
    pots.forEach((p, i) => expect(p.isMain).toBe(i === 0));
  });
  test('folded player funds the pot without eligibility', () => {
    const players = seats(50, 100, 100, 75);
    players.get('3')!.isFolded = true;
    expect(engine.calculateSidePots(players)).toEqual([
      { amount: 200, isMain: true, eligiblePlayers: ['0', '1', '2'] },
      { amount: 125, isMain: false, eligiblePlayers: ['1', '2'] },
    ]);
  });
});
test('blinds wrap and leave the original balances unchanged', () => {
  const players = seats(0, 0, 0);
  const { updatedPlayers, pot } = engine.postBlinds(players, 2);
  expect([...updatedPlayers.values()].map(p => p.chips)).toEqual([495, 490, 500]);
  expect(players.get('0')!.chips).toBe(500);
  expect(pot).toBe(15);
});
test('an all-in small blind does not shift the big blind', () => {
  const players = seats(0, 0, 0);
  players.get('1')!.chips = 2;
  const { updatedPlayers, pot } = engine.postBlinds(players, 0);
  expect(pot).toBe(12);
  expect(updatedPlayers.get('1')!.status).toBe(PlayerStatus.ALL_IN);
  expect(updatedPlayers.get('2')!.currentBet).toBe(10);
});
test.each([PlayerStatus.FOLDED, PlayerStatus.ALL_IN, PlayerStatus.ACTIVE])(
  'round completion with %s player',
  status => {
    const players = seats(10, 10, 5);
    Object.assign(players.get('2')!, { status, isFolded: status === PlayerStatus.FOLDED });
    expect(engine.isBettingRoundComplete(players, 10)).toBe(false);
    for (const id of ['0', '1']) players.get(id)!.hasActed = true;
    expect(engine.isBettingRoundComplete(players, 10)).toBe(status !== PlayerStatus.ACTIVE);
  }
);
