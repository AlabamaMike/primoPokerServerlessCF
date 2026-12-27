import { action, engine, seats, validate } from './betting-fixtures';
import { GamePhase, PlayerStatus } from '@primo-poker/shared';
import type { BettingAction } from '@primo-poker/core';

function round(...bets: number[]) {
  let players = seats(...bets),
    pot = bets.reduce((a, b) => a + b, 0),
    bet = Math.max(...bets);
  return {
    play(id: string, type: BettingAction['type'], amount = 0) {
      const move = action(type, amount, id);
      const validation = validate(players, move, bet);
      expect(validation.isValid).toBe(true);
      move.amount = validation.correctedAmount ?? amount;
      const result = engine.processAction(move, players, pot);
      players = result.updatedPlayers;
      pot = result.newPot;
      bet = Math.max(bet, players.get(id)!.currentBet);
      expect([...players.values()].reduce((sum, p) => sum + p.chips, pot)).toBe(bets.length * 500);
      return { players, pot, bet, complete: engine.isBettingRoundComplete(players, bet) };
    },
  };
}
test('multiple re-raises reopen betting', () => {
  const r = round(0, 5, 10);
  r.play('0', 'raise', 20);
  r.play('1', 'raise', 45);
  expect(r.play('2', 'raise', 90).complete).toBe(false);
  r.play('0', 'call');
  expect(r.play('1', 'call')).toMatchObject({ pot: 300, complete: true });
});
test('multiple all-ins create layers with different eligible sets', () => {
  const p = seats(0, 0, 0);
  p.get('0')!.chips = 25;
  p.get('1')!.chips = 75;
  let state = { updatedPlayers: p, newPot: 0 };
  for (const id of p.keys())
    state = engine.processAction(action('all-in', 0, id), state.updatedPlayers, state.newPot);
  expect(state.newPot).toBe(600);
  expect(engine.calculateSidePots(state.updatedPlayers).map(p => p.eligiblePlayers)).toEqual([
    ['0', '1', '2'],
    ['1', '2'],
    ['2'],
  ]);
});
test('the big blind must act even after everyone calls', () => {
  const r = round(0, 5, 10);
  r.play('0', 'call');
  expect(r.play('1', 'call').complete).toBe(false);
  expect(r.play('2', 'check').complete).toBe(true);
});
test.each([14, 15])('minimum additional raise from the small blind %i', amount => {
  expect(validate(seats(5, 10), action('raise', amount)).isValid).toBe(amount === 15);
});
test('everyone checks', () => {
  const r = round(0, 0, 0);
  r.play('0', 'check');
  r.play('1', 'check');
  expect(r.play('2', 'check').complete).toBe(true);
});
test('fold terminates heads up action', () => {
  const { players, complete } = round(5, 10).play('0', 'fold');
  expect(players.get('0')!.status).toBe(PlayerStatus.FOLDED);
  expect(complete).toBe(true);
});
test('heads up button posts the small blind', () => {
  const { updatedPlayers } = engine.postBlinds(seats(0, 0), 1);
  expect(updatedPlayers.get('1')!.currentBet).toBe(5);
  expect(engine.postBlinds(seats(0), 0).pot).toBe(0);
});
test('missing player', () =>
  expect(validate(seats(0), action('call', 0, 'absent')).error).toMatch(/not found/));
test.each([-10, 0.5, Infinity])('reject invalid amount %i', n =>
  expect(validate(seats(0), action('raise', n)).isValid).toBe(false)
);
test('fold is final', () => {
  const { players } = round(0, 5, 10).play('0', 'fold');
  expect(validate(players, action('call')).error).toMatch(/folded/);
});
test('cannot check facing a straddle', () => {
  const p = seats(10, 20);
  expect(validate(p, action('check'), 20).isValid).toBe(false);
  expect(engine.getBettingRules('0', p, 20, GamePhase.PRE_FLOP).callAmount).toBe(10);
});
test('pot carries antes and previous streets', () => {
  const { newPot } = engine.processAction(action('bet', 25), seats(0, 0, 0), 33);
  expect(newPot).toBe(58);
});
test('odd contributions do not drop chips', () => {
  expect(engine.calculateSidePots(seats(11, 25, 25)).map(p => p.amount)).toEqual([33, 28]);
});
test('short all-in may be below minimum', () => {
  const p = seats(0, 10);
  p.get('0')!.chips = 6;
  expect(validate(p, action('all-in'))).toEqual({ isValid: true, correctedAmount: 6 });
});
test('new street resets wagers and actions without changing chips', () => {
  const { players } = round(0, 0).play('0', 'bet', 10);
  expect(engine.resetForNewRound(players).get('0')).toMatchObject({
    currentBet: 0,
    chips: 490,
    hasActed: false,
  });
});
test.each([2, 6, 9])('rapid calls around %i seats conserve the pot', n => {
  const r = round(...Array(n).fill(0));
  r.play('0', 'bet', 25);
  for (let i = 1; i < n - 1; i++) r.play(String(i), 'call');
  expect(r.play(String(n - 1), 'call')).toMatchObject({ complete: true, pot: n * 25 });
});
