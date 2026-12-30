const { WalletManagerDurableObject: Wallet } = require('../wallet-manager-do');
const { sendWallet } = require('../signed-wallet');
const { state, request } = require('./worker-fixtures');
function ledger(s = state(), config = {}) {
  const env = {
    WALLET_HMAC_SECRET: crypto.randomUUID(),
    WALLET_ADMIN_TOKEN: crypto.randomUUID(),
    WALLET_CONFIG: config,
  };
  const wallet = new Wallet(s, env);
  const send = (path, body, headers = {}) =>
    sendWallet(wallet, request('/wallet/' + path, body, undefined, headers), env);
  const balance = async playerId =>
    (await (await send('spendable?playerId=' + playerId)).json()).balance;
  const admin = (path, body) => send(path, body, { 'X-Admin-Token': env.WALLET_ADMIN_TOKEN });
  return { send, admin, balance, s };
}
const playerId = 'a',
  tableId = 't',
  holdId = 'h';
const seat = { playerId, tableId, holdId, amount: 500, kind: 'reserve' };
test('seat reservations and settlements are durable, unique and bound to the seat', async () => {
  const { send, s, balance } = ledger();
  expect((await send('spendable')).status).toBe(400);
  expect(await balance(playerId)).toBe(10000);
  const op = params => send('table-funds', { ...seat, ...params });
  for (const invalid of [
    { playerId: '' },
    { tableId: '' },
    { holdId: '' },
    { kind: 'unknown' },
    { amount: 0 },
    { amount: -1 },
    { amount: 1.5 },
  ]) {
    expect((await op(invalid)).status).toBe(400);
  }
  expect((await op({ kind: 'settle' })).status).toBe(409);
  expect((await op({})).ok).toBe(true);
  expect(await balance(playerId)).toBe(9500);
  expect((await op({})).ok).toBe(true);
  for (const conflict of [
    { amount: 600 },
    { playerId: 'b' },
    { tableId: 'x' },
    { holdId: 'other' },
  ])
    expect((await op(conflict)).status).toBe(409);
  const settlement = { ...seat, kind: 'settle', amount: 725 };
  expect((await send('table-funds', settlement)).ok).toBe(true);
  const reboot = ledger(s);
  expect((await reboot.send('table-funds', settlement)).ok).toBe(true);
  expect((await reboot.send('table-funds', seat)).status).toBe(409);
  expect(await reboot.balance(playerId)).toBe(10225);
  const end = Date.now() + 5000;
  const result = await (
    await reboot.send('transactions?tableId=t&startDate=1&endDate=' + end + '&limit=10')
  ).json();
  expect(result.data.transactions).toHaveLength(2);
  expect(
    (await (await reboot.send('transactions?playerId=missing&type=deposit')).json()).data
      .transactions
  ).toEqual([]);
});
test('low daily buy-in limit leaves available funds untouched', async () => {
  const { send, balance } = ledger(state(), { dailyBuyinLimit: 400 });
  expect((await send('table-funds', seat)).status).toBe(400);
  expect(await balance(playerId)).toBe(10000);
});
test('only pre-migration buy-in holds release through legacy route', async () => {
  const s = state(),
    { send } = ledger(s, { incremental: false });
  expect((await send('legacy-release', seat)).status).toBe(409);
  await send('table-funds', seat);
  const old = s.values.get('walletState');
  old.frozenAmounts.a.push({ ...seat, reason: 'buy_in', id: 'old', amount: 90 });
  const restart = ledger(s);
  expect(await restart.balance('a')).toBe(9410);
  expect((await (await restart.send('legacy-release', seat)).json()).data.cashedOut).toBe(90);
  expect((await restart.send('legacy-release', seat)).status).toBe(409);
  expect(await restart.balance('a')).toBe(9500);
});
test('deposit receipts survive restart, conflict on changed input and respect both limits', async () => {
  const { send, s } = ledger();
  const body = { playerId, amount: 50000, idempotencyKey: 'key', method: 'bank' };
  const response = await send('deposit', body);
  expect(response.ok).toBe(true);
  const next = ledger(s);
  expect(await (await next.send('deposit', body)).json()).toEqual(await response.json());
  expect((await next.send('deposit', { ...body, amount: 1 })).status).toBe(409);
  expect((await next.send('deposit', { playerId, amount: 1 })).status).toBe(400);
  expect((await next.send('deposit', { playerId, amount: 10.5 })).status).toBe(400);
  expect(await next.balance('a')).toBe(60000);
  for (let i = 0; i < 3; i++)
    expect((await send('deposit', { playerId: 'b', amount: 5 })).status).toBe(200);
  const limited = await send('deposit', { playerId: 'b', amount: 5 });
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
});
test('bounded ledger, admin reporting, missing approvals and authorization errors', async () => {
  const { send, admin, s } = ledger(state(), { maxTransactionsPerPlayer: 2 });
  for (const path of [
    'approve-transaction',
    'security-logs',
    'audit-logs',
    'admin/risk-score',
    'admin/pending-transactions',
    'admin/bulk-approve',
    'admin/analytics',
    'admin/search-transactions',
  ]) {
    expect((await send(path)).status).toBe(401);
  }
  expect(
    (await send('admin/analytics', undefined, { 'X-Admin-Token': crypto.randomUUID() })).status
  ).toBe(401);
  for (const path of [
    'initialize',
    'deposit',
    'withdraw',
    'legacy-release',
    'process-winnings',
    'transfer',
    'table-funds',
    'rollback-buy-in',
    'rollback-hand',
    'collect-rake',
    'admin/bulk-approve',
    'approve-transaction',
  ])
    expect((await admin(path)).status).toBe(405);
  for (const path of ['approval-status', 'admin/risk-score'])
    expect((await admin(path)).status).toBe(400);
  expect((await admin('approve-transaction', { approvalId: 'unknown' })).status).toBe(400);
  expect(
    (await admin('admin/bulk-approve', { approvalIds: ['unknown'], approved: false })).ok
  ).toBe(true);
  expect((await send('initialize', { playerId })).status).toBe(200);
  for (let i = 1; i <= 3; i++) await send('deposit', { playerId, amount: i, description: 'test' });
  expect(s.values.get('wallet:v2:account:a').transactions).toHaveLength(2);
  for (const path of [
    'admin/analytics',
    'stats',
    'security-logs',
    'admin/pending-transactions',
    'admin/risk-score?playerId=a',
    'audit-logs?playerId=a&startDate=1&endDate=2&limit=1&action=initialize',
  ])
    expect((await admin(path)).ok).toBe(true);
  const search = async params =>
    (await (await admin('admin/search-transactions' + params)).json()).data.transactions;
  expect(await search('')).toHaveLength(2);
  expect(await search('?query=test&minAmount=3&type=deposit')).toHaveLength(1);
  expect(await search('?query=other&type=buy_in')).toEqual([]);
  for (const period of ['monthly', 'yearly', 'daily', 'unknown']) {
    expect((await (await send('rake-stats?period=' + period)).json()).data.totalRake).toBe(0);
  }
});
test('rollbacks require matching holds, losing wallets must have sufficient balance', async () => {
  const { send, balance } = ledger();
  expect((await send('rollback-buy-in', seat)).status).toBe(404);
  await balance('a');
  expect((await send('rollback-buy-in', seat)).ok).toBe(false);
  const hand = {
    tableId,
    handId: 'hand',
    losers: [{ playerId: 'b', amount: 10001 }],
    winners: [{ playerId: 'a', amount: 10001 }],
  };
  expect((await send('process-winnings', hand)).status).toBe(400);
  expect(await balance('a')).toBe(10000);
});

test('incremental storage can roll forward and back with in-flight, replayed and failed holds', async () => {
  const s = state();
  const start = incremental => ledger(s, { incremental, dailyBuyinLimit: 800 });
  const legacy = start(false);
  expect((await legacy.send('table-funds', seat)).ok).toBe(true);
  const snapshot = structuredClone(s.values.get('walletState'));
  const next = start(true);
  expect(await next.balance(playerId)).toBe(9500);
  expect((await next.send('table-funds', { ...seat, playerId: 'b', holdId: 'b' })).ok).toBe(true);
  const settle = { ...seat, kind: 'settle', amount: 725 };
  expect((await next.send('table-funds', settle)).ok).toBe(true);
  const rollback = start(false);
  expect(await rollback.balance('b')).toBe(9500);
  expect((await rollback.send('table-funds', settle)).ok).toBe(true);
  expect(await rollback.balance(playerId)).toBe(10225);
  const second = { ...seat, tableId: 'x', holdId: 'second' };
  expect((await rollback.send('table-funds', second)).status).toBe(400);
  second.amount = 200;
  s.storage.put.mockRejectedValueOnce(new Error('storage unavailable'));
  expect((await rollback.send('table-funds', second)).ok).toBe(false);
  expect(await rollback.balance(playerId)).toBe(10225);
  expect((await rollback.send('table-funds', second)).ok).toBe(true);
  expect(await start(true).balance(playerId)).toBe(10025);
  expect(s.values.get('walletState')).toEqual(snapshot);
  s.values.delete('wallet:v2:account:a');
  expect((await start(false).send('spendable?playerId=a')).ok).toBe(false);
});

test('large atomic commits reload all pages and only rewrite the accounts that changed', async () => {
  const { WalletStorage } = require('../wallet-storage');
  const { serialize } = require('node:v8');
  const { storage, values } = state();
  storage.list.mockImplementation(
    async ({ prefix, startAfter = '', limit }) =>
      new Map([...values].filter(([k]) => k.startsWith(prefix) && k > startAfter).slice(0, limit))
  );
  const legacy = new WalletStorage(storage, false);
  const original = await legacy.load();
  for (let i = 0; i < 1000; i++) {
    const id = String(i).padStart(4, '0');
    original.wallets.set(id, { playerId: id, balance: 10000 });
    original.transactions.set(id, [{ playerId: id, type: 'deposit', amount: 10000 }]);
  }
  original.totalTransactions = 1000;
  await legacy.commit(original, {});
  const size = serialize(storage.put.mock.calls[0][0]).length;
  const writer = new WalletStorage(storage, true);
  const data = await writer.load();
  for (const id of [...data.wallets.keys()].slice(0, 130)) writer.changed(id);
  await writer.commit(data, { receipt: true });
  expect(storage.put.mock.calls.slice(1).map(([batch]) => Object.keys(batch).length)).toEqual([
    128, 4,
  ]);
  storage.list.mockClear();
  const reader = new WalletStorage(storage, false);
  const recovered = await reader.load();
  expect(storage.list).toHaveBeenCalledTimes(5);
  expect(recovered.wallets.size).toBe(1000);
  expect(recovered.transactions).toEqual(original.transactions);
  reader.changed('0400');
  await reader.commit(recovered, {});
  const [delta] = storage.put.mock.calls.at(-1);
  expect(Object.keys(delta).sort()).toEqual(['wallet:v2:account:0400', 'wallet:v2:head']);
  expect(serialize(delta).length).toBeLessThan(size / 100);
  values.get('walletState').totalTransactions++;
  await expect(reader.load()).rejects.toThrow('version mismatch');
  values.delete('wallet:v2:head');
  await expect(reader.load()).rejects.toThrow('Missing wallet storage header');
});
