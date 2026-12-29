// Reopen the same local SQLite store in fresh Workers before and after activation.
const { Miniflare } = require('miniflare');
const { randomUUID } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

test('wallet overlay survives activation, paging, rollback and replay on SQLite', async t => {
  const durableObjectsPersist = await mkdtemp(join(tmpdir(), 'primo-ledger-'));
  const secret = randomUUID();
  t.after(() => rm(durableObjectsPersist, { recursive: true, force: true }));
  async function phase(incremental, verify) {
    const mf = new Miniflare({
      host: '127.0.0.1',
      modules: true,
      scriptPath: join(__dirname, 'dist/backend.mjs'),
      compatibilityDate: '2025-09-30',
      compatibilityFlags: ['nodejs_compat'],
      bindings: { ENVIRONMENT: 'test', WALLET_HMAC_SECRET: secret, WALLET_CONFIG: { incremental } },
      durableObjects: { WALLET_DO: { className: 'WalletManagerDurableObject', useSQLite: true } },
      durableObjectsPersist,
    });
    try {
      const ns = await mf.getDurableObjectNamespace('WALLET_DO');
      const wallet = ns.get(ns.idFromName('test'));
      await verify(async id => {
        const response = await wallet.fetch('https://wallet/wallet/spendable?playerId=' + id);
        assert.equal(response.status, 200);
        return (await response.json()).balance;
      }, wallet);
    } finally {
      await mf.dispose();
    }
  }
  const { outputFiles } = require('esbuild').buildSync({
    entryPoints: [join(__dirname, '../../../packages/persistence/src/signed-wallet.ts')],
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const mod = { exports: {} };
  new Function('module', outputFiles[0].text)(mod);
  async function funds(wallet, id, kind = 'reserve') {
    const body = {
      playerId: String(id),
      holdId: 'seat-' + id,
      tableId: 'test',
      kind,
      amount: kind === 'settle' ? 150 : 100,
    };
    const req = new Request('https://wallet/wallet/table-funds', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const response = await mod.exports.sendWallet(
      {
        fetch: request =>
          wallet.fetch(request.url, {
            method: 'POST',
            headers: Object.fromEntries(request.headers),
            body: JSON.stringify(body),
          }),
      },
      req,
      { WALLET_HMAC_SECRET: secret }
    );
    assert.equal(response.status, 200, await response.text());
  }
  await phase(false, async (_, wallet) => {
    await funds(wallet, 0);
    await funds(wallet, 1);
  });
  await phase(true, async (balance, wallet) => {
    assert.equal(await balance(0), 9900);
    await funds(wallet, 0, 'settle');
    for (let i = 2; i <= 35; i++) await funds(wallet, i);
  });
  await phase(false, async (balance, wallet) => {
    await funds(wallet, 0, 'settle');
    assert.equal(await balance(0), 10050);
    for (let i = 1; i <= 35; i++) assert.equal(await balance(i), 9900);
    await funds(wallet, 35, 'settle');
  });
  await phase(true, async balance => {
    assert.equal(await balance(35), 10050);
    assert.equal(await balance(1), 9900);
  });
});
