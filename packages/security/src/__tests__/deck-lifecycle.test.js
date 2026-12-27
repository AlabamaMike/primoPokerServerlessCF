const { DeckCommitmentScheme: D } = require('../deck-commitment');
const { CryptoHelpers: C } = require('../crypto-helpers');
test.each([0, 65537])('rejects invalid buffer size %i', n =>
  expect(() => C.generateSecureBytes(n)).toThrow(/length/)
);
test.each([
  [1, 1],
  [-1, 2],
  [0, 2 ** 32],
])('rejects invalid bounds %i %i', (a, b) => expect(() => C.generateSecureInteger(a, b)).toThrow());
test('byte utilities handle copies, mismatches and disposal', async () => {
  const a = C.generateSeed(),
    b = a.slice();
  expect(a).toHaveLength(32);
  expect(C.constantTimeCompare(a, b)).toBe(true);
  b[0] ^= 1;
  expect(C.constantTimeCompare(a, b)).toBe(false);
  expect(C.constantTimeCompare(a, b.slice(1))).toBe(false);
  C.secureClear(b);
  expect([...b]).toEqual(Array(32).fill(0));
  expect(C.generateSecureInteger(1, 2)).toBeGreaterThanOrEqual(1);
  expect(await C.sha256Hex('deck')).toEqual(await C.sha256Hex(new TextEncoder().encode('deck')));
  expect(await C.deriveKey(a, b, 'test', 24)).toHaveLength(24);
});
test('entropy validation rejects empty or uniform input', () => {
  expect(() => C.mixEntropy([])).toThrow();
  for (const n of [0, 255])
    expect(C.validateEntropy(new Uint8Array(8).fill(n)).isValid).toBe(false);
  expect(C.validateEntropy(Uint8Array.from({ length: 32 }, (_, i) => i)).isValid).toBe(true);
});
test('counter advances, forced and expired state refresh', async () => {
  const state = await C.createRandomState('table');
  expect((await C.collectEntropy('table', 'seat')).length).toBeGreaterThan(state.entropy.length);
  expect(await C.refreshRandomState(state, 'table')).toBe(state);
  const { newState, data } = await C.generateFromState(state, 16);
  expect(data).toHaveLength(16);
  expect(newState.counter).toBe(state.counter + 1);
  expect((await C.refreshRandomState(newState, 'table', true)).counter).toBe(0);
  expect((await C.refreshRandomState({ ...newState, lastRefresh: 0 }, 'table')).counter).toBe(0);
});
const deck = D.createStandardDeck();
test('a complete deck round trips through the portable commitment format', async () => {
  const c = await D.createCommitment(deck, 't', 'g');
  expect(deck).toHaveLength(52);
  const imported = D.importCommitment(D.exportCommitment(c));
  expect(imported).toEqual(c);
  expect(await D.verifyDeckOrder(deck, await C.sha256Hex(JSON.stringify(deck)))).toBe(true);
  const reveal = await D.shuffleAndReveal(deck, imported);
  expect(await D.verifyReveal(reveal)).toMatchObject({ isValid: true, errors: [] });
  const incorrect = {
    ...reveal.revealProof,
    commitmentVerified: false,
    shuffleVerified: false,
    deckIntegrity: false,
  };
  expect((await D.verifyReveal({ ...reveal, revealProof: incorrect })).proofValid).toBe(false);
  expect(await D.verifyReveal({ ...reveal, originalDeck: deck.slice(1) })).toMatchObject({
    isValid: false,
    commitmentValid: false,
    shuffleValid: false,
  });
});
test('batch associates games with their own ordered deck', async () => {
  const reverse = deck.slice().reverse();
  const [first, second] = await D.createCommitmentBatch([deck, reverse], 't', ['a', 'b']);
  expect((await D.verifyCommitment(reverse, second)).isValid).toBe(true);
  await expect(D.shuffleAndReveal(reverse, first)).rejects.toThrow(/Invalid commitment/);
  for (const change of [{ timestamp: 0 }, { version: 'unknown' }, { deckSize: 51 }])
    expect((await D.verifyCommitment(deck, { ...first, ...change })).isValid).toBe(false);
  expect((await D.verifyCommitment(Array(52).fill(deck[0]), first)).isValid).toBe(false);
  await expect(D.createCommitmentBatch([deck], 't', [])).rejects.toThrow(/match/);
  await expect(D.createCommitment([], 't', 'g')).rejects.toThrow(/empty/);
  expect(() => D.importCommitment('broken')).toThrow(/import/);
  expect(() => D.importCommitment('{}')).toThrow(/import/);
});

describe.each([
  ['current', require('../shuffle-verifier')],
  ['alternate', require('../shuffle-verifier-new')],
])('%s verifier', (_name, { ShuffleVerifier, MentalPoker, SecureRNG }) => {
  test('replays a deal and checks that only the recorded deal verifies', async () => {
    const v = new ShuffleVerifier();
    const original = await v.generateDeck();
    const deal = await v.shuffleDeck(original, 'test');
    expect(deal.shuffledCards).toHaveLength(52);
    expect(await v.verifyFairness(deal)).toBe(true);
    for (const change of [
      { nonce: 'different' },
      { shuffleProof: 'wrong' },
      { shuffledCards: [] },
      { shuffledCards: deal.shuffledCards.slice().reverse() },
      { shuffledCards: null },
    ]) {
      expect(await v.verifyFairness({ ...deal, ...change })).toBe(false);
    }
    await expect(v.shuffleDeck({ ...original, nonce: 'changed' }, 'test')).rejects.toThrow(
      /Invalid/
    );
  });
  test('player commitments, seed formats and shuffle membership', async () => {
    const commitment = await MentalPoker.generateSharedSecret(['fixture']);
    const p = { playerId: 'a', secret: 'fixture', commitment };
    expect(await MentalPoker.verifyPlayerCommitments([p])).toBe(true);
    expect(await MentalPoker.verifyPlayerCommitments([p, { ...p, secret: 'other' }])).toBe(false);
    expect(SecureRNG.generateSeed()).toMatch(/^[0-9a-f]+$/);
    expect(SecureRNG.shuffleArray([1, 2, 3]).sort()).toEqual([1, 2, 3]);
  });
});
