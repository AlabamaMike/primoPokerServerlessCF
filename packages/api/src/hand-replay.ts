import type { Card } from '@primo-poker/shared';
import { cardId } from './equity';

type Award = { playerId: string; amount: number };
type Post = Award & { type: string };
type Seat = {
  id: string;
  username?: string;
  seat?: number;
  openingStack?: number;
  paid: number;
  award: number;
};
export interface CompletedHand {
  dealCommitment?: string;
  gameId: string;
  tableId: string;
  tableName?: string;
  format: string;
  gameType: string;
  handNumber: number;
  tableNumber?: number;
  round?: number;
  completedAt: number;
  dealerId: string;
  smallBlindId: string;
  bigBlindId: string;
  smallBlind: number;
  bigBlind: number;
  blindPosts?: Post[];
  players: Seat[];
  truncated: boolean;
  actions: {
    playerId: string;
    phase: string;
    action: string;
    raised: boolean;
    automatic: boolean;
    chips: number;
  }[];
  communityCards: Card[];
  showdown: { playerId: string; cards: Card[] }[];
  winners: Award[];
  refunds: Award[];
  pots: { amount: number; eligible: string[]; awards?: Award[] }[];
  pot: number;
}

const streets = ['pre_flop', 'flop', 'turn', 'river'];
const revealed = [0, 3, 4, 5];
export function replay(h: CompletedHand, player: string, privateCards: Card[] | null) {
  const owner = h.players.find(p => p.id === player);
  if (!owner) throw Error('Missing seat');
  const shown = h.showdown?.find(s => s.playerId === player)?.cards;
  const cards = privateCards ?? shown ?? [];
  const ids = [...cards, ...h.communityCards].map(cardId);
  const known =
    cards.length === (h.gameType === 'omaha' ? 4 : 2) &&
    !ids.includes(-1) &&
    new Set(ids).size === ids.length;
  const seats = h.players.map(({ id, seat, username, openingStack }) => ({
    id,
    seat,
    username,
    openingStack,
  }));
  const live = new Set(seats.map(s => s.id));
  const stacks = new Map(seats.map(s => [s.id, s.openingStack]));
  const streetPaid = new Map<string, number>();
  const paid = new Map<string, number>();
  const posted = h.blindPosts?.length === 2;
  let pot = 0,
    street = 0,
    bet = h.bigBlind;
  function commit(id: string, chips: number) {
    pot += chips;
    const total = (paid.get(id) ?? 0) + chips;
    paid.set(id, total);
    const wager = (streetPaid.get(id) ?? 0) + chips;
    streetPaid.set(id, wager);
    bet = Math.max(bet, wager);
  }
  for (const post of h.blindPosts ?? []) commit(post.playerId, post.amount);
  const decisions: number[] = [];
  const actions = h.actions.map(({ playerId, phase, action, raised, automatic, chips }, index) => {
    const next = streets.indexOf(phase);
    if (next !== street) {
      street = next;
      streetPaid.clear();
      bet = 0;
    }
    const total = paid.get(playerId) ?? 0;
    const opening = stacks.get(playerId);
    const stackBefore = posted && opening !== undefined ? opening - total : null;
    const toCall = posted ? bet - (streetPaid.get(playerId) ?? 0) : null;
    const callCost = toCall === null || stackBefore === null ? null : Math.min(toCall, stackBefore);
    // Indicative price if betting ended here. Exclude unmatched amounts
    // above a short caller's contribution cap, including from folded seats.
    const eligible =
      callCost === null
        ? null
        : callCost + [...paid.values()].reduce((sum, n) => sum + Math.min(n, total + callCost), 0);
    const opponents = live.size - 1;
    const own = playerId === player && !automatic;
    if (own) decisions.push(index);
    const potBefore = posted ? pot : null;
    if (action === 'fold') live.delete(playerId);
    commit(playerId, chips);
    return {
      index,
      phase,
      playerId,
      action,
      automatic,
      raised,
      chips,
      own,
      opponents,
      board: h.communityCards.slice(0, revealed[street] ?? 0),
      potBefore,
      potAfter: posted ? pot : null,
      stackBefore,
      stackAfter: stackBefore === null ? null : stackBefore - chips,
      toCall,
      callCost,
      callPrice: callCost && eligible ? callCost / eligible : null,
    };
  });
  return {
    gameId: h.gameId,
    tableId: h.tableId,
    tableName: h.tableName,
    gameType: h.gameType,
    format: h.format,
    completedAt: h.completedAt,
    handNumber: h.handNumber,
    tableNumber: h.tableNumber,
    round: h.round,
    dealerId: h.dealerId,
    smallBlindId: h.smallBlindId,
    bigBlindId: h.bigBlindId,
    bigBlind: h.bigBlind,
    smallBlind: h.smallBlind,
    blindPosts: posted ? h.blindPosts : null,
    seats,
    truncated: !!h.truncated,
    actions,
    decisions,
    hero: {
      playerId: player,
      cards: known ? cards : [],
      source: !known ? 'unavailable' : privateCards ? 'private' : 'showdown',
      netChips: owner.award - owner.paid,
    },
    settlement: {
      communityCards: h.communityCards,
      showdown: h.showdown ?? [],
      pot: h.pot,
      pots: h.pots,
      refunds: h.refunds ?? [],
      winners: h.winners,
      players: h.players.map(({ id, paid, award }) => ({ id, paid, award })),
    },
  };
}
