const { WalletManagerDurableObject: Wallet } = require('../wallet-manager-do');
const { sendWallet } = require('../signed-wallet');
const { state, request } = require('./worker-fixtures');
const { observeWallet, assessment, releaseWallet, containment } = require('../wallet-containment');
const healthy = {
  invalid: 0,
  discrepancies: 0,
  history: { anomalies: 0 },
  gross: 10000,
  held: 0,
  available: 10000,
};
const bad = { ...healthy, discrepancies: 1 };
test('missing, stale and replayed evidence cannot trigger a hold or release one', async () => {
  const { storage } = state();
  const record = (id, now, e = bad) => observeWallet(storage, e, id, now);
  expect(assessment({ ...healthy, history: null })).toBe('unknown');
  expect(assessment({ ...healthy, held: 7 })).toBe('mismatch');
  expect(assessment({ ...healthy, history: { anomalies: 1 } })).toBe('mismatch');
  expect(assessment({ ...healthy, invalid: 1 })).toBe('mismatch');
  await record('one', 0);
  expect((await record('later', 60001)).incident).toBeNull();
  expect((await record('later', 60002)).incident).toBeNull();
  expect((await record('reset', 60003, healthy)).first).toBeNull();
  expect((await record('clear', 60004, healthy)).incident).toBeNull();
  await record('fresh', 60005);
  const g = await record('again', 60006);
  expect(g.incident).toBeTruthy();
  expect(await record('new', 60007, healthy)).toEqual(g);
  const release = (e = healthy, id = 'release') =>
    releaseWallet(storage, e, g.incident, 'admin', id);
  expect(await release(bad)).toBe(false);
  expect(await release({ ...healthy, gross: null })).toBe(false);
  expect(await release()).toBe(true);
  expect(await release()).toBe(true);
  expect(await release(healthy, 'other')).toBe(false);
  expect((await containment(storage)).incident).toBeNull();
});
test('real journal mismatch contains new funding across restarts and leaves settlement and refunds available', async () => {
  const s = state(),
    env = { WALLET_HMAC_SECRET: crypto.randomUUID() };
  const send = (path, body) =>
    sendWallet(new Wallet(s, env), request('/wallet/' + path, body), env);
  const seat = { playerId: 'a', tableId: 'test', holdId: 'h', kind: 'reserve', amount: 200 };
  expect((await send('table-funds', seat)).ok).toBe(true);
  expect((await send('withdraw', { playerId: 'a', amount: 25 })).ok).toBe(true);
  const history = await (
    await send('staff', { actor: 'admin', playerId: 'a', id: 'lookup', action: 'wallet' })
  ).json();
  const transactionId = history.data.transactions.find(t => t.type === 'withdrawal').id;
  const storageKey = 'wallet:v2:account:a';
  const saved = structuredClone(s.values.get(storageKey));
  s.values.get(storageKey).wallet.balance++;
  const inspect = async (actor = 'scheduled-reconciliation') =>
    (await (await send('staff', { action: 'reconcile', actor, id: crypto.randomUUID() })).json())
      .data;
  expect((await inspect('administrator')).guard.first).toBeNull();
  expect((await inspect()).guard.first).toBeTruthy();
  const { incident } = (await inspect()).guard;
  expect(incident).toBeTruthy();
  expect((await send('table-funds', seat)).ok).toBe(true);
  expect((await send('table-funds', { ...seat, holdId: 'new', tableId: 'other' })).status).toBe(
    409
  );
  expect((await send('economy', { player: 'a', action: 'redeem' })).status).toBe(409);
  for (const path of ['deposit', 'transfer', 'withdraw'])
    expect((await send(path, { playerId: 'a', amount: 10 })).status).toBe(409);
  const release = () =>
    send('staff', {
      actor: 'admin',
      action: 'release-guard',
      transactionId: incident,
      id: 'release',
    });
  expect((await release()).status).toBe(409);
  s.values.set(storageKey, saved);
  const refund = { actor: 'admin', playerId: 'a', id: 'refund', action: 'refund', transactionId };
  expect((await send('staff', refund)).ok).toBe(true);
  expect((await send('staff', refund)).ok).toBe(true);
  expect((await send('table-funds', { ...seat, kind: 'settle' })).ok).toBe(true);
  expect((await inspect()).guard.incident).toBe(incident);
  expect((await release()).ok).toBe(true);
  expect((await inspect()).guard.incident).toBeNull();
});
