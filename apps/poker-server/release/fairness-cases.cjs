const assert = require('node:assert/strict');
module.exports = function (test, { DeckManager, startHand, act, commitDeal, dealReceipt, replay }) {
  test('shuffle rejects incomplete ranges and draws fresh entropy', t => {
    const random = t.mock.method(crypto, 'getRandomValues', words => words.fill(0));
    random.mock.mockImplementationOnce(words => words.fill(0xffffffff));
    const deck = new DeckManager();
    assert.equal(random.mock.callCount(), 2);
    assert.equal(new Set(deck.cards.map(c => c.suit + c.rank)).size, 52);
    deck.shuffle();
    assert.equal(random.mock.callCount(), 3);
  });
  test('board royal splits an odd pot left of the button in Hold’em but needs two hole cards in Omaha', async () => {
    const { verifyHand } = await import('./verify-hand.mjs');
    const cards = s =>
      s
        .split(' ')
        .map(c => ({
          rank: c.slice(0, -1),
          suit: { h: 'hearts', d: 'diamonds', c: 'clubs', s: 'spades' }[c.at(-1)],
        }));
    for (const gameType of ['texas_holdem', 'omaha']) {
      const omaha = gameType === 'omaha';
      const holes = (
        omaha ? ['8s 9s 4c 6c', '2h 3h 5d 6d', '7h 8h 9h 10h'] : ['8s 9s', '2h 3h', '7h 8h']
      ).map(cards);
      const head = holes.flat().concat(cards('2d 10s Js Qs 3d Ks 4d As'));
      const deck = head.concat(
        new DeckManager().cards.filter(c => !head.some(x => x.rank === c.rank && x.suit === c.suit))
      );
      const seats = ['a', 'b', 'c'].map((id, seat) => ({ id, seat, openingStack: 10 }));
      const blindPosts = [
        { playerId: 'b', type: 'small_blind', amount: 1 },
        { playerId: 'c', type: 'big_blind', amount: 2 },
      ];
      const hand = {
        gameId: crypto.randomUUID(),
        tableId: 't',
        gameType,
        seats,
        dealerId: 'a',
        blindPosts,
      };
      const secret = crypto.randomUUID();
      const { commitment, digests } = await commitDeal(secret, hand, deck);
      const awards = omaha
        ? [{ playerId: 'a', amount: 9 }]
        : [
            { playerId: 'a', amount: 4 },
            { playerId: 'b', amount: 5 },
          ];
      Object.assign(hand, {
        bigBlind: 2,
        smallBlind: 1,
        communityCards: cards('10s Js Qs Ks As'),
        players: seats.map((p, i) => ({ ...p, paid: 3, award: awards[i]?.amount ?? 0 })),
        actions: [
          ['a', 'call', 2],
          ['b', 'call', 1],
          ['c', 'check', 0],
          ['b', 'bet', 1],
          ['c', 'call', 1],
          ['a', 'call', 1],
          ['c', 'fold', 0],
        ].map(([playerId, action, chips], i) => ({
          phase: i < 3 ? 'pre_flop' : 'flop',
          playerId,
          action,
          chips,
        })),
        showdown: [
          { playerId: 'a', cards: holes[0] },
          { playerId: 'b', cards: holes[1] },
        ],
        winners: awards,
        pot: 9,
        pots: [{ amount: 9, eligible: ['a', 'b'], awards }],
      });
      const v = replay(hand, 'a', holes[0]);
      v.fairness = await dealReceipt(secret, commitment, digests, v);
      assert.equal((await verifyHand(v, commitment)).status, 'verified');
      v.settlement.pots[0].awards[0].amount++;
      assert.equal((await verifyHand(v, commitment)).status, 'mismatch');
    }
  });
  for (const gameType of ['texas_holdem', 'omaha']) {
    test(
      gameType +
        ' independent replays check actual deals, side pots and refunds in reverse join order',
      async () => {
        const { verifyHand } = await import('./verify-hand.mjs');
        for (let n = 2; n <= 10; n++) {
          const players = new Map(
            Array.from({ length: n }, (_, seat) => [
              String(seat),
              {
                holdId: crypto.randomUUID(),
                id: String(seat),
                position: { seat },
                chips: 10 + seat * 20,
              },
            ]).reverse()
          );
          const t = {
            tableId: crypto.randomUUID(),
            config: { smallBlind: 1, bigBlind: 2, gameType },
            buttonPosition: -1,
            players,
            handNumber: 0,
          };
          const orders = new Map();
          assert(startHand(t, orders));
          const g = t.game,
            order = orders.get(g.gameId);
          assert.equal(order.length, 52);
          const secret = crypto.randomUUID();
          const { commitment, digests } = await commitDeal(secret, { ...g, gameType }, order);
          await assert.rejects(
            commitDeal(secret, { ...g, gameType }, [order[1], ...order.slice(1)])
          );
          while (g.activePlayerId) assert.equal(act(t, g.activePlayerId, 'all_in'), undefined);
          assert.equal(g.phase, 'finished');
          const hand = {
            ...g,
            gameType,
            actions: t.actions,
            smallBlind: 1,
            bigBlind: 2,
            pot: g.pots.reduce((n, p) => n + p.amount, 0),
            showdown: g.seats.map(p => ({ playerId: p.id, cards: players.get(p.id).holeCards })),
            players: g.seats.map(p => ({
              ...p,
              paid: g.contributions[p.id],
              award: g.winners.find(x => x.playerId === p.id)?.amount ?? 0,
            })),
          };
          const view = replay(hand, '0', players.get('0').holeCards);
          view.fairness = await dealReceipt(secret, commitment, digests, view);
          assert.equal(view.fairness.openings.length, n + 3);
          assert.deepEqual(await verifyHand(view, commitment), {
            status: 'verified',
            pot: hand.pot,
            visibleCards: n * (gameType === 'omaha' ? 4 : 2) + 5,
          });
          assert.equal((await verifyHand(view, 'a'.repeat(64))).status, 'mismatch');
          for (const change of [
            v => v.settlement.winners[0].amount++,
            v => (v.settlement.showdown[1].cards[0] = v.hero.cards[0]),
            v => v.seats[0].openingStack++,
            v => v.settlement.pots[0].eligible.pop(),
            v => v.blindPosts[0].amount++,
            v => v.settlement.refunds[0].amount++,
          ]) {
            const altered = structuredClone(view);
            change(altered);
            assert.equal((await verifyHand(altered, commitment)).status, 'mismatch');
          }
          for (const partial of [{ truncated: true }, { fairness: null }, { blindPosts: null }]) {
            assert.equal(
              (await verifyHand({ ...view, ...partial }, commitment)).status,
              'unavailable'
            );
          }
        }
      }
    );
  }
};
