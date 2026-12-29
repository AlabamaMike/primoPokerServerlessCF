import { sealCards, openCards } from '../replay-cards';
import { Rank, Suit } from '@primo-poker/shared';

test('only the dealt player and game can read a private replay envelope', async () => {
  const secret = crypto.randomUUID();
  const cards = [
    { rank: Rank.ACE, suit: Suit.HEARTS },
    { rank: Rank.TWO, suit: Suit.CLUBS },
  ];
  const seats = [
    { id: 'a', holeCards: cards },
    { id: 'b', holeCards: cards },
  ];
  const envelopes = await sealCards(secret, 'hand', seats);
  expect(Object.keys(envelopes)).toEqual(['a', 'b']);
  const data = envelopes.a!;
  expect(data).not.toEqual(envelopes.b);
  expect(data).not.toEqual((await sealCards(secret, 'hand', seats)).a);
  expect(await openCards(secret, 'hand', 'a', data)).toEqual(cards);
  expect(await openCards(secret, 'hand', 'b', data)).toBeNull();
  expect(await openCards(secret, 'other', 'a', data)).toBeNull();
  expect(await openCards('rotated', 'hand', 'a', data)).toBeNull();
  expect(await openCards(secret, 'hand', 'a', data.slice(4))).toBeNull();
});
