// Standalone ES module for the browser or Node 22+. No dependencies, network,
// secrets or game-engine imports. Pass the root saved BEFORE acting.
const protocol = 'primo.deal.v1';
const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const suits = ['clubs', 'diamonds', 'hearts', 'spades'];
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const chips = n => Number.isSafeInteger(n) && n >= 0;
const encode = cards => cards.map(({ rank, suit }) => [rank, suit]);
const hash = async value => {
  const raw = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(value))
  );
  return [...new Uint8Array(raw)].map(b => b.toString(16).padStart(2, '0')).join('');
};

function choose(items, n) {
  if (n === 0) return [[]];
  if (items.length < n) return [];
  const [first, ...rest] = items;
  return [...choose(rest, n - 1).map(v => [first, ...v]), ...choose(rest, n)];
}
function five(cards) {
  const values = cards.map(c => ranks.indexOf(c.rank) + 2).sort((a, b) => b - a);
  const flush = cards.every(c => c.suit === cards[0].suit);
  const grouped = [...new Set(values)]
    .map(rank => [rank, values.filter(v => v === rank).length])
    .sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const straight =
    grouped.length === 5
      ? values[0] - values[4] === 4
        ? values[0]
        : values.join() === '14,5,4,3,2'
          ? 5
          : 0
      : 0;
  const shape = grouped.map(([, n]) => n).join('');
  const category =
    straight && flush
      ? 8
      : shape === '41'
        ? 7
        : shape === '32'
          ? 6
          : flush
            ? 5
            : straight
              ? 4
              : shape === '311'
                ? 3
                : shape === '221'
                  ? 2
                  : shape === '2111'
                    ? 1
                    : 0;
  const kickers = straight ? [straight] : grouped.map(([rank]) => rank);
  let score = category;
  for (let i = 0; i < 5; i++) score = score * 15 + (kickers[i] ?? 0);
  return score;
}
function best(variant, hole, board) {
  const hands =
    variant === 'omaha'
      ? choose(hole, 2).flatMap(pair => choose(board, 3).map(triple => [...pair, ...triple]))
      : choose([...hole, ...board], 5);
  return Math.max(...hands.map(five));
}
function awards(rows, expected) {
  check(
    rows.length === expected.size &&
      new Set(rows.map(x => x.playerId)).size === rows.length &&
      rows.every(x => chips(x.amount) && expected.get(x.playerId) === x.amount),
    'awards'
  );
}
function settlement(h, shown) {
  const s = h.settlement,
    ids = h.seats.map(p => p.id);
  const live = new Set(ids),
    paid = new Map(ids.map(id => [id, 0]));
  const pay = (id, n) => {
    check(live.has(id) && chips(n), 'contributions');
    paid.set(id, paid.get(id) + n);
  };
  check(h.blindPosts.length === 2, 'blinds');
  for (const post of h.blindPosts) pay(post.playerId, post.amount);
  let pot = h.blindPosts.reduce((sum, p) => sum + p.amount, 0);
  let lastStreet = 0;
  for (const [i, a] of h.actions.entries()) {
    const street = ['pre_flop', 'flop', 'turn', 'river'].indexOf(a.phase);
    const width = [0, 3, 4, 5][street];
    const before = h.seats.find(p => p.id === a.playerId).openingStack - paid.get(a.playerId);
    check(
      street >= lastStreet &&
        a.index === i &&
        a.board.length === width &&
        JSON.stringify(encode(a.board)) ===
          JSON.stringify(encode(s.communityCards.slice(0, width))),
      'street'
    );
    check(
      a.potBefore === pot &&
        a.potAfter === pot + a.chips &&
        a.stackBefore === before &&
        a.stackAfter === before - a.chips,
      'action totals'
    );
    lastStreet = street;
    pot += a.chips;
    pay(a.playerId, a.chips);
    if (a.action === 'fold') live.delete(a.playerId);
  }
  for (const p of h.seats)
    check(chips(p.openingStack) && paid.get(p.id) <= p.openingStack, 'stack');
  const [top, next] = [...paid].sort((a, b) => b[1] - a[1]);
  const refunds = new Map();
  if (top[1] > next[1] && live.has(top[0])) {
    refunds.set(top[0], top[1] - next[1]);
    paid.set(top[0], next[1]);
  }
  awards(s.refunds, refunds);
  check(
    live.size > 0 &&
      (live.size === 1
        ? shown.size === 0
        : shown.size === live.size &&
          s.communityCards.length === 5 &&
          [...live].every(id => shown.has(id))),
    'showdown'
  );
  const scores = new Map(
    [...live].map(id => [
      id,
      live.size === 1 ? 0 : best(h.gameType, shown.get(id), s.communityCards),
    ])
  );
  const button = ids.indexOf(h.dealerId);
  const clockwise = [...ids.slice(button + 1), ...ids.slice(0, button + 1)];
  const layers = [];
  let lower = 0;
  for (const upper of [...new Set([...live].map(id => paid.get(id)))].sort((a, b) => a - b)) {
    const amount = [...paid.values()].reduce(
      (sum, x) => sum + Math.max(0, Math.min(x, upper) - lower),
      0
    );
    if (amount)
      layers.push({
        amount,
        eligible: clockwise.filter(id => live.has(id) && paid.get(id) >= upper),
      });
    lower = upper;
  }
  const extra = [...paid.values()].reduce((sum, x) => sum + Math.max(0, x - lower), 0);
  if (extra && layers.length) layers.at(-1).amount += extra;
  else if (extra) layers.push({ amount: extra, eligible: [...live] });
  check(
    s.pots.length === layers.length && s.pot === [...paid.values()].reduce((a, b) => a + b, 0),
    'pot'
  );
  const wins = new Map();
  for (const [i, layer] of layers.entries()) {
    const p = s.pots[i];
    check(
      p.amount === layer.amount &&
        p.eligible.length === layer.eligible.length &&
        layer.eligible.every(id => p.eligible.includes(id)),
      'eligibility'
    );
    const maximum = Math.max(...layer.eligible.map(id => scores.get(id)));
    const winners = layer.eligible.filter(id => scores.get(id) === maximum);
    const split = new Map(
      winners.map((id, j) => [
        id,
        Math.floor(p.amount / winners.length) + Number(j < p.amount % winners.length),
      ])
    );
    awards(p.awards, split);
    for (const [id, n] of split) wins.set(id, (wins.get(id) ?? 0) + n);
  }
  awards(s.winners, wins);
  check(
    s.players.length === ids.length &&
      new Set(s.players.map(p => p.id)).size === ids.length &&
      s.players.every(
        p => paid.has(p.id) && p.paid === paid.get(p.id) && p.award === (wins.get(p.id) ?? 0)
      ),
    'totals'
  );
  check(h.hero.netChips === (wins.get(h.hero.playerId) ?? 0) - paid.get(h.hero.playerId), 'net');
}
export async function verifyHand(h, expected) {
  if (!h?.fairness || !expected || h.truncated || !h.blindPosts) return { status: 'unavailable' };
  try {
    const f = h.fairness,
      s = h.settlement,
      n = h.seats.length;
    check(f.protocol === protocol && digest(expected) && f.commitment === expected, 'commitment');
    check(
      n >= 2 &&
        n <= 10 &&
        ['texas_holdem', 'omaha'].includes(h.gameType) &&
        new Set(h.seats.map(p => p.id)).size === n &&
        h.seats.some(p => p.id === h.dealerId) &&
        h.seats.every(
          (p, i) => Number.isInteger(p.seat) && p.seat >= 0 && (!i || h.seats[i - 1].seat < p.seat)
        ),
      'seats'
    );
    check(f.digests.length === n + 4 && f.digests.every(digest), 'digests');
    check(
      expected ===
        (await hash([
          protocol,
          h.tableId,
          h.gameId,
          h.gameType,
          h.dealerId,
          h.seats.map(p => [p.id, p.seat, p.openingStack]),
          h.blindPosts.map(b => [b.playerId, b.type, b.amount]),
          f.digests,
        ])),
      'header'
    );
    const shown = new Map(s.showdown.map(p => [p.playerId, p.cards]));
    check(
      shown.size === s.showdown.length && [0, 3, 4, 5].includes(s.communityCards.length),
      'reveals'
    );
    const open = new Map(),
      seen = new Set();
    const hero = h.seats.findIndex(p => p.id === h.hero.playerId);
    check(hero >= 0 && h.hero.cards.length === (h.gameType === 'omaha' ? 4 : 2), 'hero');
    for (const [i, seat] of h.seats.entries()) {
      const cards = shown.get(seat.id);
      if (i === hero && cards)
        check(
          JSON.stringify(encode(cards)) === JSON.stringify(encode(h.hero.cards)),
          'hero showdown'
        );
      if (cards || i === hero) {
        check((cards ?? h.hero.cards).length === h.hero.cards.length, 'card count');
        open.set(i, cards ?? h.hero.cards);
      }
    }
    const board = s.communityCards;
    if (board.length) open.set(n, board.slice(0, 3));
    if (board.length >= 4) open.set(n + 1, board.slice(3, 4));
    if (board.length === 5) open.set(n + 2, board.slice(4));
    check(f.openings.length === open.size, 'openings');
    for (const { index, salt } of f.openings) {
      const cards = open.get(index);
      check(cards && digest(salt), 'opening');
      open.delete(index);
      for (const c of cards) {
        const id = c.rank + '/' + c.suit;
        check(ranks.includes(c.rank) && suits.includes(c.suit) && !seen.has(id), 'card');
        seen.add(id);
      }
      check(
        f.digests[index] ===
          (await hash([protocol, 'group', h.gameId, index, salt, encode(cards)])),
        'cards'
      );
    }
    settlement(h, shown);
    return { status: 'verified', visibleCards: seen.size, pot: s.pot };
  } catch {
    return { status: 'mismatch' };
  }
}
