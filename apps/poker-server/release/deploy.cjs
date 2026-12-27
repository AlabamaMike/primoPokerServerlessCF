const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const upload = require('./upload.cjs');
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const base = '/accounts/' + account;
const name = stage => 'primo-poker-server' + (stage ? '-staging' : '');
const url = stage => 'https://' + name(stage) + '.alabamamike.workers.dev/api/';
async function request({ method, path, body }) {
  const response = await fetch('https://api.cloudflare.com/client/v4' + path, {
    method,
    body,
    headers: { Authorization: 'Bearer ' + token, ...(typeof body==='string'?{'Content-Type':'application/json'}:{}) },
  });
  if (!response.ok) throw Error('Cloudflare ' + method + ' failed with HTTP ' + response.status);
  return response.json();
}
async function current(stage) {
  const path = base + '/workers/scripts/' + name(stage) + '/deployments';
  const versions = (await request({ method: 'GET', path })).result.deployments[0].versions;
  if (versions.length !== 1 || versions[0].percentage !== 100)
    throw Error('Unexpected traffic split');
  return versions[0].version_id;
}
async function ready(stage, sha) {
  let passes = 0;
  for (let i = 0; i < 30; i++) {
    try {
      // An old deployment can still have a cached /health response for five minutes.
      const res = await fetch(url(stage) + 'health?probe=' + crypto.randomUUID(), {
        signal: AbortSignal.timeout(10000),
        cache: 'no-store',
      });
      const h = (await res.json()).data;
      if (
        h?.version !== sha.slice(0, 12) ||
        h.status !== 'healthy' ||
        h.environment !== (stage ? 'staging' : 'production')
      )
        throw Error();
      for (const [path, status] of [
        ['tables', 200],
        ['lobby/tables', 200],
        ['profiles', 200],
        ['wallet/balance', 401],
        ['admin/me', 401],
      ]) {
        if (
          (await fetch(url(stage) + path, { signal: AbortSignal.timeout(10000) })).status !== status
        )
          throw Error();
      }
      if (++passes === 3) return;
    } catch {
      passes = 0;
    }
    await delay(4000);
  }
  throw Error('Health verification failed for ' + name(stage));
}
async function release() {
  if (!account || !token) throw Error('Configure CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
  const js = readFileSync(__dirname + '/dist/backend.mjs');
  const sha = createHash('sha256').update(js).digest('hex');
  const prod = await current(false);
  const stage = await current(true);
  const operationsDB = require('./operations-db.cjs');
  const query = await operationsDB(request,base,true,stage);
  console.log(await upload(request, base, true, js, sha, stage));
  await ready(true, sha);
  const tested = await current(true);
  await require('./admin-cases.cjs')(url(true),query);
  execFileSync(process.execPath, ['staging.cjs', 'stage'], {
    cwd: __dirname,
    stdio: 'inherit',
    timeout: 360000,
    env: { PATH: process.env.PATH },
  });
  if (tested !== (await current(true))) throw Error('Staging changed during tests');
  await ready(true, sha);
  if (tested !== (await current(true))) throw Error('Staging changed after verification');
  await operationsDB(request,base,false,prod);
  console.log(await upload(request, base, false, js, sha, prod));
  await ready(false, sha);
}
release().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
