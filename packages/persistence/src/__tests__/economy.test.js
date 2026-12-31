const { state, request } = require('./worker-fixtures');
const { Economy, reconciled } = require('../economy');
const { cosmetics } = require('../challenges');
const { WalletManagerDurableObject: Wallet } = require('../wallet-manager-do');
const { sendWallet } = require('../signed-wallet');
const day = 24 * 60 * 60 * 1000;
const player = 'a';
const policy = {
  action: 'policy',
  review: 'reviewed',
  enabled: true,
  revision: 0,
  idempotencyKey: 'open',
};
const grant = { action: 'grant', player, points: 300, idempotencyKey: 'grant' };
const buy = (sku = 'entry-100', expectedPoints = 100) => ({
  action: 'redeem',
  player,
  sku,
  expectedPoints,
  idempotencyKey: crypto.randomUUID(),
});
const account = { action: 'account', player };
const report = { action: 'report' };
function bank(s = state()) {
  const at = time => new Economy(s.storage, time);
  const run = async (cmd, time = 0, code) => {
    const r = await at(time).dispatch(cmd);
    const result = await r.json();
    expect(result.error?.code).toBe(code);
    expect(r.ok).toBe(!code);
    return result.data;
  };
  return { s, run, at };
}
test('grants, launch gate, reward and order receipts survive storage failures and retries', async () => {
  const { s, run } = bank();
  expect((await run(report)).reconciled).toBe(true);
  await run(buy(), 0, 'STORE_PAUSED');
  await run({ ...policy, review: null }, 0, 'POLICY_CONFLICT');
  expect(await run(policy)).toEqual(await run(policy));
  await run({ ...policy, review: 'other' }, 0, 'ECONOMY_KEY_USED');
  await run({ ...policy, idempotencyKey: 'stale' }, 0, 'POLICY_CONFLICT');
  await run(buy(), 0, 'INSUFFICIENT_POINTS');
  await run(buy('entry-100', 50), 0, 'OFFER_CHANGED');
  await run(buy('unknown'), 0, 'OFFER_CHANGED');
  for (const points of [0, 1.5, 5001]) await run({ ...grant, points }, 0, 'INVALID_POINTS');
  s.storage.put.mockRejectedValueOnce(new Error('disk full'));
  await expect(run(grant)).rejects.toThrow('disk full');
  expect((await run(account)).points).toBe(0);
  const receipt = await run(grant);
  expect(await bank(s).run(grant)).toEqual(receipt);
  await run({ ...grant, points: 100 }, 0, 'ECONOMY_KEY_USED');
  const earn = { action: 'earn', player, rewardId: cosmetics[0].id };
  await run({ ...earn, rewardId: 'unknown' }, 0, 'REWARD_INVALID');
  expect(await run(earn)).toEqual(await run(earn));
  const order = buy('velvet', 50);
  const velvet = await run(order);
  await run(buy('velvet', 50), 0, 'ALREADY_OWNED');
  expect((await run(account)).styles).toEqual(['velvet']);
  const undo = { action: 'refund', player, orderId: velvet.orderId, idempotencyKey: 'undo' };
  await run(undo, day, 'REFUND_UNAVAILABLE');
  const refunded = await run(undo, day - 1);
  expect(await run(undo, day + 1)).toEqual(refunded);
  await run({ ...undo, idempotencyKey: 'again' }, day, 'REFUND_UNAVAILABLE');
  expect(await run(order, day)).toEqual(velvet);
  expect((await run(account, day)).items).toEqual([]);
  const meter = await run(report, day);
  expect(meter.inventory.points).toBe(350);
  expect(meter.daily[1].products.velvet).toMatchObject({ spent: 50, refunded: 50, returned: 1 });
  expect(meter.flow.earned).toBe(50);
  expect(reconciled(meter)).toBe(true);
  meter.inventory.points++;
  expect(reconciled(meter)).toBe(false);
  s.values.get('economy:totals').inventory.held++;
  await expect(run(buy())).rejects.toThrow('ledger mismatch');
});
test('temporary access ends at expiry and the same ticket cannot be held twice', async () => {
  const { s, run, at } = bank();
  await run(grant);
  await run(policy);
  const pass = buy('premium-30', 150);
  const order = await run(pass);
  const styles = { action: 'styles', players: [player] };
  await run({ ...styles, players: [] }, 0, 'INVALID_PLAYERS');
  expect((await run(styles)).a).toContain('premium-host');
  const end = 30 * day;
  const t = {
    player,
    amount: 100,
    action: 'hold',
    orderId: (await run(buy())).orderId,
    hold: 'seat',
  };
  expect(await at(0).ticket({ ...t, amount: 1 })).toBeNull();
  expect(await at(0).ticket({ ...t, orderId: order.orderId })).toBeNull();
  await s.storage.put(await at(1).ticket(t));
  expect(await at(2).ticket(t)).toBeNull();
  expect(await at(2).ticket({ ...t, action: 'use', hold: 'other' })).toBeNull();
  await run(
    { action: 'refund', player, orderId: t.orderId, idempotencyKey: 'undo' },
    2,
    'REFUND_UNAVAILABLE'
  );
  expect((await run(styles, end)).a).toEqual([]);
  expect((await run(account, end - 1)).premiumUntil).toBe(end);
  expect((await run(account, end)).premiumUntil).toBeNull();
  expect((await run(account, end)).items).toHaveLength(1);
  await s.storage.put(await at(end).ticket({ ...t, action: 'release' }));
  expect(await at(end).ticket(t)).toBeNull();
  expect(await run(pass, end)).toEqual(order);
  expect((await run(report, end)).flow).toMatchObject({ released: 1, expired: 2 });
});
test('bounded sweeps resume on the next account, expire once and retain receipts', async () => {
  const { s, run } = bank();
  s.storage.list.mockImplementation(
    async ({ prefix, limit, startAfter = '' }) =>
      new Map(
        [...s.values]
          .filter(([key]) => key.startsWith(prefix) && key > startAfter)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, limit)
      )
  );
  await run(policy);
  for (let i = 0; i < 33; i++) {
    await run({ ...grant, player: String(i) });
    await run({ ...buy(), player: String(i) });
  }
  const sweep = () => run({ action: 'sweep' }, 31 * day);
  expect(await sweep()).toEqual({ expired: 32 });
  expect(await sweep()).toEqual({ expired: 1 });
  expect(await sweep()).toEqual({ expired: 0 });
  expect((await run(report, 31 * day)).inventory.items).toBe(0);
  await s.storage.put('economy:cursor', 'z');
  await sweep();
  expect(await s.storage.get('economy:cursor')).toBe('');
  await run({ ...grant, points: 5000 }, 32 * day);
  for (let i = 0; i < 24; i++) await run(buy(), 32 * day);
  await run(buy(), 32 * day, 'INVENTORY_FULL');
});
test('signed wallet restarts preserve entry, cancellation and payout exactly once', async () => {
  const s = state();
  const env = { WALLET_HMAC_SECRET: crypto.randomUUID() };
  const send = (path, body) =>
    sendWallet(new Wallet(s, env), request('/wallet/' + path, body), env);
  const balance = async () => (await (await send('spendable?playerId=a')).json()).balance;
  expect((await new Wallet(s, env).fetch(request('/wallet/economy', grant))).ok).toBe(false);
  expect((await send('economy')).status).toBe(405);
  for (const cmd of [policy, grant]) expect((await send('economy', cmd)).ok).toBe(true);
  const ticketId = (await (await send('economy', buy())).json()).data.orderId;
  const seat = {
    kind: 'reserve',
    playerId: player,
    tournament: true,
    tableId: 'event',
    holdId: 'one',
    ticketId,
    amount: 100,
  };
  const op = async (params, status = 200) =>
    expect((await send('table-funds', { ...seat, ...params })).status).toBe(status);
  await op({ tournament: false }, 409);
  await op({ amount: 50 }, 409);
  await op({ playerId: 'other' }, 409);
  await op({});
  const toggle = async (enabled, revision) => {
    const result = await send('economy', { ...policy, enabled, revision, idempotencyKey: 'policy-' + revision });
    expect(result.ok).toBe(true);
  };
  await toggle(false, 1);
  await op({}); // replay of the original hold stays valid
  for (const id of [ticketId, crypto.randomUUID()]) {
    const rejected = await send('table-funds', { ...seat, ticketId: id, holdId: 'new' });
    expect(rejected.status).toBe(409);
    expect((await rejected.json()).code).toBe('STORE_PAUSED');
  }
  await op({ ticketId: undefined }, 409);
  expect(await balance()).toBe(10000);
  const cancel = { kind: 'settle', cancelEntry: true, ticketId: undefined };
  await op({ ...cancel, amount: 200 }, 409);
  await op(cancel);
  await op(cancel);
  expect(await balance()).toBe(10000);
  await toggle(true, 2);
  await op({ holdId: 'two' });
  const finish = { holdId: 'two', kind: 'settle', ticketId: undefined, amount: 200 };
  await op(finish);
  await op(finish);
  expect(await balance()).toBe(10200);
  await op({ holdId: 'three' }, 409);
  const result = (await (await send('economy', report)).json()).data;
  expect(result.reconciled).toBe(true);
  expect(result.flow).toMatchObject({ used: 1, entryChips: 100, released: 1, held: 2 });
});
