import { BettingEngine, BettingAction } from '@primo-poker/core';
import { GamePlayer, GamePhase, PlayerStatus } from '@primo-poker/shared';

export const engine = new BettingEngine(5, 10);
export function seats(...bets: number[]) {
  const players = new Map<string, GamePlayer>();
  bets.forEach((currentBet, i) => {
    const id = String(i);
    players.set(id, {
      id,
      username: 'player' + id,
      email: id + '@example.test',
      status: PlayerStatus.ACTIVE,
      chipCount: 500,
      timeBank: 30,
      isDealer: i === 0,
      chips: 500 - currentBet,
      currentBet,
      hasActed: false,
      isFolded: false,
      isAllIn: false,
    });
  });
  return players;
}
export function action(type: BettingAction['type'], amount = 0, playerId = '0'): BettingAction {
  return { type, amount, playerId, timestamp: 123 };
}
export function validate(players: Map<string, GamePlayer>, move: BettingAction, bet = 10) {
  return engine.validateAction(move, players, bet, GamePhase.PRE_FLOP);
}
