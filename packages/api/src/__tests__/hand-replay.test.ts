import { replay, type CompletedHand } from '../hand-replay';
import { equity, cardId, strength } from '../equity';
import { type Card } from '@primo-poker/shared';

function cards(s: string): Card[] {
  return s
    .split(' ')
    .map(
      token =>
        ({
          suit: ({ c: 'clubs', d: 'diamonds', h: 'hearts', s: 'spades' } as Record<string, string>)[
            token.at(-1)!
          ],
          rank: token.slice(0, -1),
        }) as Card
    );
}
const hero = cards('Ac Ad');
const fixture = {
  gameType: 'texas_holdem',
  bigBlind: 10,
  players: ['a', 'b', 'c'].map((id, i) => ({
    id,
    openingStack: i === 0 ? 100 : 500,
    paid: 100,
    award: 0,
  })),
  blindPosts: [
    { playerId: 'b', amount: 5 },
    { playerId: 'a', amount: 10 },
  ],
  actions: [
    { playerId: 'c', phase: 'pre_flop', action: 'raise', chips: 320, decisionMs: 423 },
    { playerId: 'b', phase: 'pre_flop', action: 'fold', chips: 0, automatic: true },
    { playerId: 'a', phase: 'pre_flop', action: 'call', chips: 90 },
  ],
  communityCards: cards('3c 5h 10c 7c 8s'),
  showdown: [{ playerId: 'a', cards: hero }],
  refunds: [{ playerId: 'c', amount: 220 }],
} as unknown as CompletedHand;

test('short call excludes unmatchable side money and retains folded chips', () => {
  const r = replay(fixture, 'a', hero);
  expect(r.decisions).toEqual([2]);
  expect(r.actions[2]).toMatchObject({
    opponents: 1,
    potBefore: 335,
    potAfter: 425,
    toCall: 310,
    stackBefore: 90,
    stackAfter: 0,
    callCost: 90,
    callPrice: 90 / 205,
    board: [],
  });
  expect(r.settlement.refunds).toEqual(fixture.refunds);
  expect(JSON.stringify(r)).not.toContain('decisionMs');
  expect(replay(fixture, 'b', null).decisions).toEqual([]);
  expect(replay(fixture, 'c', null).actions[0]?.opponents).toBe(2);
  expect(() => replay(fixture, 'outsider', null)).toThrow();
});
test('legacy hands preserve public cards, missing fields and truncation', () => {
  const legacy = { ...fixture, truncated: true };
  delete legacy.blindPosts;
  expect(replay(legacy, 'a', null)).toMatchObject({
    truncated: true,
    blindPosts: null,
    hero: { source: 'showdown', cards: hero },
  });
  expect(replay(legacy, 'b', null).hero).toMatchObject({ source: 'unavailable', cards: [] });
  expect(replay(legacy, 'b', null).actions[0]).toMatchObject({
    toCall: null,
    callPrice: null,
    potBefore: null,
    stackAfter: null,
  });
});
test('river nuts, forced splits, wheel, Omaha two-card rule and bounded simulations', () => {
  const royal = cards('10c Jc Qc Kc Ac');
  expect(equity(cards('4h 5s'), royal, 1)).toMatchObject({
    ties: 990,
    equity: 0.5,
    losses: 0,
    method: 'exact',
  });
  expect(equity(cards('Kc Ac'), cards('10c Jc Qc 4d 7s'), 1)).toMatchObject({
    wins: 990,
    equity: 1,
  });
  expect(equity(cards('4h 5s'), royal, 3).equity).toBe(0.25);
  const rank = (s: string, board: Card[]) => strength(cards(s).map(cardId), board.map(cardId));
  const low = cards('2c 3d 4c 5s 9d');
  expect(rank('Ac 7s', low)).toBeGreaterThan(rank('9c 9s', low));
  expect(rank('Ac 7s', low)).toBeLessThan(rank('6c 7s', low));
  expect(rank('9c 8c 2h 4d', royal)).toBeGreaterThan(rank('7d 8h 3s 5c', royal));
  const pre = equity(hero, [], 1);
  expect(pre.equity).toBeGreaterThan(0.82);
  expect(pre.equity).toBeLessThan(0.88);
  expect(pre).toEqual(equity([...hero].reverse(), [], 1));
  expect(() => equity(hero, hero, 1)).toThrow();
  expect(() => equity(hero, [], 10)).toThrow();
  expect(() => equity(cards('Xc Ac'), [], 1)).toThrow();
});
