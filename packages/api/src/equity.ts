import type { Card } from '@primo-poker/shared';

// IDs 0..51, rank in the low 13 bits of each suit's mask. Scores order
// categories first, then up to five ranks from most to least significant.
const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const suits = ['clubs', 'diamonds', 'hearts', 'spades'];
const category = 1 << 20;
const top = (bits: number) => 31 - Math.clz32(bits);
const remove = (bits: number) => bits ^ (1 << top(bits));
function kickers(bits: number, count: number) {
  let value = 0;
  for (let i = 0; i < count; i++, bits = remove(bits)) value = 16 * value + top(bits);
  return value;
}
function straight(bits: number) {
  // Duplicate the ace below the deuce to include a five-high straight.
  const run = (bits << 1) | (bits >> 12);
  const pairs = run & (run << 1);
  return top(pairs & (pairs << 2) & (run << 4));
}

function score(cards: number[]) {
  let one = 0,
    two = 0,
    three = 0,
    four = 0;
  const suits = [0, 0, 0, 0];
  for (const card of cards) {
    const bit = 1 << card % 13,
      suit = Math.floor(card / 13);
    four |= three & bit;
    three |= two & bit;
    two |= one & bit;
    one |= bit;
    suits[suit] = suits[suit]! | bit;
  }
  for (const mask of suits) {
    let rest = mask;
    for (let i = 0; i < 4 && rest; i++) rest &= rest - 1;
    if (rest) {
      // Five suited cards in at most seven cannot coexist with quads or a full house.
      const high = straight(mask);
      return high >= 0 ? 8 * category + high : 5 * category + kickers(mask, 5);
    }
  }
  if (four) return 7 * category + 16 * top(four) + top(one ^ four);
  if (three) {
    const pair = two ^ (1 << top(three));
    if (pair) return 6 * category + 16 * top(three) + top(pair);
  }
  const high = straight(one);
  if (high >= 0) return 4 * category + high;
  if (three) return 3 * category + 256 * top(three) + kickers(one ^ three, 2);
  if (two && remove(two))
    return 2 * category + 16 * kickers(two, 2) + top(one ^ two ^ remove(remove(two)));
  if (two) return category + 4096 * top(two) + kickers(one ^ two, 3);
  return kickers(one, 5);
}

export function strength(hole: number[], board: number[]) {
  if (hole.length === 2) return score([...hole, ...board]);
  let best = 0;
  for (let i = 0; i < 3; i++)
    for (let j = i + 1; j < 4; j++)
      for (let a = 0; a < 3; a++)
        for (let b = a + 1; b < 4; b++)
          for (let c = b + 1; c < 5; c++)
            best = Math.max(best, score([hole[i]!, hole[j]!, board[a]!, board[b]!, board[c]!]));
  return best;
}

export function cardId(card: Card) {
  const rank = ranks.indexOf(card.rank),
    suit = suits.indexOf(card.suit);
  return rank < 0 || suit < 0 ? -1 : 13 * suit + rank;
}

// Isolated, repeatable simulation for finished hands only. Never consumes
// the live deck or uses future board cards, showdown cards or player IDs.
export function equity(cards: Card[], visible: Card[], opponents: number) {
  const hero = cards.map(cardId).sort((a, b) => a - b);
  const board = visible.map(cardId).sort((a, b) => a - b);
  const known = new Set([...hero, ...board]);
  if (
    ![2, 4].includes(hero.length) ||
    ![0, 3, 4, 5].includes(board.length) ||
    !Number.isInteger(opponents) ||
    opponents < 1 ||
    opponents > 9 ||
    known.has(-1) ||
    known.size !== hero.length + board.length
  )
    throw Error('Invalid equity inputs');
  const deck = Array.from({ length: 52 }, (_, i) => i).filter(id => !known.has(id));
  let wins = 0,
    ties = 0,
    share = 0,
    trials = 0;
  function record(equal: number) {
    trials++;
    if (equal < 0) return;
    if (equal === 0) wins++;
    else ties++;
    share += 1 / (equal + 1);
  }
  const exact = hero.length === 2 && opponents === 1 && board.length === 5;
  if (exact) {
    const value = strength(hero, board);
    for (let i = 0; i < deck.length; i++)
      for (let j = i + 1; j < deck.length; j++) {
        const other = strength([deck[i]!, deck[j]!], board);
        record(other > value ? -1 : Number(other === value));
      }
  } else {
    // Deterministic xorshift32 and partial Fisher-Yates draws, without replacement.
    let seed = 0x64817f31;
    const draws = 5 - board.length + opponents * hero.length;
    // Omaha scores 60 combinations per player. Bound CPU per request.
    const samples = hero.length === 4 ? 1024 : 4096;
    for (let i = 0; i < samples; i++) {
      for (let j = 0; j < draws; j++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        const pick = j + Math.floor(((seed >>> 0) / 4294967296) * (deck.length - j));
        const temp = deck[pick]!;
        deck[pick] = deck[j]!;
        deck[j] = temp;
      }
      const runout = [...board, ...deck.slice(0, 5 - board.length)];
      const value = strength(hero, runout);
      let equal = 0;
      for (let j = 5 - board.length; j < draws; j += hero.length) {
        const other = strength(deck.slice(j, j + hero.length), runout);
        if (other > value) {
          equal = -1;
          break;
        }
        if (other === value) equal++;
      }
      record(equal);
    }
  }
  return {
    method: exact ? 'exact' : 'monte_carlo',
    model: 'uniform_random',
    trials,
    opponents,
    wins,
    ties,
    losses: trials - wins - ties,
    equity: share / trials,
  };
}
