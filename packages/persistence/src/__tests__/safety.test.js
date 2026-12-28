const { chatAllowed, inspectLedger, pairSignals } = require('../safety');

describe('chat boundaries', () => {
  test.each([
    '',
    '   ',
    'hi\x01',
    'ＳＨＩＴ',
    's\u200bhit',
    'https://example.invalid',
    'www.invalid',
    'discord.gg/test',
  ])('blocks %s', message => {
    expect(chatAllowed(message)).toBe(false);
  });
  test('does not match inside normal words', () =>
    expect(chatAllowed('Nice hand, Cassidy!')).toBe(true));
});

describe('retained ledger reconciliation', () => {
  const initial = {
    playerId: 'p',
    id: 'first',
    amount: 100,
    type: 'deposit',
    balance: 100,
    totalBalance: 100,
    frozenAmount: 0,
  };
  const seat = {
    playerId: 'p',
    id: 'seat',
    amount: -30,
    type: 'buy_in',
    balance: 70,
    totalBalance: 100,
    frozenAmount: 30,
  };
  function review({
    rows = [initial, seat],
    balance = 100,
    holds = [30],
    maximum = 1000,
    filter = '',
  } = {}) {
    return inspectLedger(
      {
        wallets: new Map([['p', { balance }]]),
        transactions: new Map(rows ? [['p', rows]] : []),
        frozenAmounts: new Map(holds ? [['p', holds.map(amount => ({ amount }))]] : []),
      },
      maximum,
      filter
    );
  }
  test('checks held and spendable amounts without leaking unrelated findings', () => {
    expect(review().counts.verified).toBe(1);
    expect(review().findings).toEqual([]);
    expect(review({ filter: 'p' }).findings[0].status).toBe('Verified');
    expect(review({ balance: 40, filter: 'other' }).findings).toEqual([]);
    expect(review({ maximum: 2 }).counts.partial).toBe(1);
    expect(review({ rows: null, holds: null }).counts.partial).toBe(1);
  });
  test('accepts a legacy gross reserve and a signed correction', () => {
    const rows = [
      { ...initial, totalBalance: undefined },
      { ...seat, balance: 100, totalBalance: undefined },
      { playerId: 'p', id: 'out', type: 'cash_out', amount: 20, balance: 90 },
      { playerId: 'p', id: 'in', type: 'deposit', amount: 1.5, balance: 91.5 },
      { ...initial, id: 'adjust', type: 'adjustment', amount: -0.5, totalBalance: 91, balance: 91 },
    ];
    expect(review({ rows, balance: 91, holds: null }).counts.legacyVerified).toBe(1);
    expect(review({ rows, balance: 91, holds: null, maximum: 5 }).counts.partial).toBe(1);
  });
  test.each([
    { id: 'first' },
    { amount: NaN },
    { playerId: 'wrong' },
    { amount: -31 },
    { balance: 60 },
    { totalBalance: 200 },
    { frozenAmount: 1.5 },
    { frozenAmount: -5 },
    { balance: -2, totalBalance: 28 },
    { totalBalance: undefined, balance: 60 },
    { totalBalance: undefined, amount: -101 },
  ])('locates broken movement %j', change => {
    expect(review({ rows: [initial, { ...seat, ...change }] }).findings[0].transactionId).toBe(
      change.id ?? seat.id
    );
  });
  test.each([
    { balance: 100.5 },
    { balance: 29 },
    { holds: [0] },
    { holds: [1.2] },
    { balance: 110 },
  ])('flags invalid wallet or holds %j', options => {
    expect(review(options).counts.anomalies).toBe(1);
  });
});

describe('cash-only pair review', () => {
  function hands(count, overrides = {}) {
    return Array.from({ length: count }, (_, i) => ({
      gameId: String(i),
      format: 'cash',
      bigBlind: 2,
      players: [
        { id: 'b', paid: 40, award: 80 },
        { id: 'a', paid: 40, award: 0 },
      ],
      actions: [
        { action: 'check', playerId: 'b' },
        { action: 'fold', playerId: 'a' },
      ],
      ...overrides,
    }));
  }
  test('bounds examples and uses a stable player ordering', () => {
    expect(pairSignals(hands(2))).toEqual([]);
    expect(pairSignals(hands(7), 'b')[0]).toMatchObject({
      first: 'a',
      second: 'b',
      hands: 7,
      largeFolds: 7,
      netBB: -140,
      examples: ['6', '5', '4', '3'],
    });
    expect(pairSignals(hands(7), 'a')).toHaveLength(1);
    expect(pairSignals(hands(7), 'c')).toEqual([]);
    expect(pairSignals(hands(5, { actions: [] }))[0].largeFolds).toBe(0);
  });
  test('excludes tournaments and invalid blinds and fields', () => {
    for (const change of [
      { format: 'tournament' },
      { bigBlind: 0 },
      { players: Array(11).fill({}) },
    ])
      expect(pairSignals(hands(22, change))).toEqual([]);
  });
  test('counts multiway co-play without attributing chips and ranks by evidence', () => {
    const group = hands(20, { players: [{ id: 'c' }, { id: 'd' }, { id: 'e' }] });
    const pairs = pairSignals([...group, ...hands(4)]);
    expect(pairs).toHaveLength(4);
    expect(pairs[0].largeFolds).toBe(4);
    expect(pairs[1].netBB).toBe(0);
    const reverse = hands(6, {
      players: [
        { id: 'c', paid: 40, award: 80 },
        { id: 'd', paid: 40, award: 0 },
      ],
      actions: [],
    });
    expect(pairSignals([...group, ...reverse])[0].netBB).toBe(120);
  });
});
