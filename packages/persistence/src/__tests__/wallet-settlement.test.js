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
    { send } = ledger(s);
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
  expect(s.values.get('walletState').transactions.a).toHaveLength(2);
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
