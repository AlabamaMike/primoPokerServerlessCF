// Seeded synthetic deals. No production player data or random source is used.
const assert = require('node:assert/strict');
const choose = (n, k, first = 0) =>
  !k
    ? [[]]
    : Array.from({ length: n - first - k + 1 }, (_, i) => i + first).flatMap(i =>
        choose(n, k - 1, i + 1).map(rest => [i, ...rest])
      );
const holdem = choose(7, 5);
const omaha = choose(4, 2).flatMap(h => choose(9, 3, 4).map(b => h.concat(b)));

// Independent five-card reference. Encode the category and all tiebreakers
// as base-15 digits, grouping equal ranks before comparing kickers.
function score(cards, indices) {
  const ranks = indices.map(i => cards[i].value).sort((a, b) => b - a);
  const flush = indices.every(i => cards[i].suit === cards[indices[0]].suit);
  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  const high =
    counts.size === 5 &&
    (ranks[0] - ranks[4] === 4 ? ranks[0] : ranks[0] === 14 && ranks[1] === 5 ? 5 : 0);
  const groups = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || b - a);
  const n = counts.get(groups[0]),
    pair = counts.get(groups[1]) === 2;
  const category =
    high && flush
      ? 8
      : n === 4
        ? 7
        : n === 3 && pair
          ? 6
          : flush
            ? 5
            : high
              ? 4
              : n === 3
                ? 3
                : n === 2 && pair
                  ? 2
                  : n === 2
                    ? 1
                    : 0;
  const digits = high ? [high] : groups;
  return digits.reduce((v, r) => 15 * v + r, category) * 15 ** (5 - digits.length);
}
module.exports = function audit({ settle, strength, cardId }, iterations) {
  let seed = 501;
  const deck = ['hearts', 'diamonds', 'spades', 'clubs'].flatMap(suit =>
    '2 3 4 5 6 7 8 9 10 J Q K A'.split(' ').map((rank, i) => ({ rank, suit, value: i + 2 }))
  );
  const results = [];
  for (const width of [2, 4])
    for (const count of [2, 3, 6])
      for (const unequal of [false, true]) {
        let ties = 0,
          pots = 0,
          splitHands = 0,
          distinct = 0,
          refunds = 0;
        for (let sample = 0; sample < iterations; sample++) {
          for (let i = 51; i > 0; i--) {
            seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
            const j = Math.floor(((i + 1) * seed) / 4294967296);
            [deck[i], deck[j]] = [deck[j], deck[i]];
          }
          const board = deck.slice(0, 5);
          const scores = [],
            simulated = [],
            contributions = {},
            players = new Map();
          for (let seat = 0; seat < count; seat++) {
            const id = String(seat),
              holeCards = deck.slice(5 + width * seat, 5 + width * (seat + 1));
            players.set(id, { id, position: { seat }, chips: 0, holeCards });
            contributions[id] = unequal ? 100 * (seat + 1) : 100;
            const all = holeCards.concat(board);
            if (strength) simulated.push(strength(holeCards.map(cardId),board.map(cardId)));
            scores.push(
              Math.max(...(width === 2 ? holdem : omaha).map(indices => score(all, indices)))
            );
          }
          // Decision analysis must order every pair exactly as the independent
          // five-card reference, even when a side pot excludes both seats.
          for (let i=0;i<simulated.length;i++) for(let j=0;j<i;j++)
            assert.equal(Math.sign(simulated[i]-simulated[j]),Math.sign(scores[i]-scores[j]));
          const total = Object.values(contributions).reduce((a, b) => a + b);
          const game = { contributions, communityCards: board, pot: total };
          settle({ players, game, buttonPosition: count - 1 });
          assert.equal(
            [...players.values()].reduce((n, p) => n + p.chips, 0),
            total
          );
          assert.equal(game.pots.length, unequal ? count - 1 : 1);
          let split = false;
          game.pots.forEach((pot, i) => {
            const best = Math.max(...scores.slice(i));
            const expected = scores.flatMap((s, j) => (j >= i && s === best ? [String(j)] : []));
            assert.deepEqual(
              pot.awards.map(a => a.playerId),
              expected,
              JSON.stringify({ width, count, sample, unequal, i })
            );
            assert.equal(pot.amount, 100 * (count - i));
            pots++;
            if (expected.length > 1) {
              ties++;
              split = true;
            }
          });
          if (split) splitHands++;
          else if (game.winners.length > 1) distinct++;
          assert.equal(game.refunds.length, Number(unequal));
          refunds += game.refunds.length;
        }
        results.push({
          width,
          count,
          unequal,
          hands: iterations,
          pots,
          ties,
          splitHands,
          distinct,
          refunds,
        });
      }
  return results;
};
