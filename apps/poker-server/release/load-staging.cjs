// Bounded, read-only staging exercise. No configurable production URL.
const assert = require('node:assert/strict');
const { HttpsProxyAgent } = require('https-proxy-agent');
const agent = process.env.HTTPS_PROXY ? new HttpsProxyAgent(process.env.HTTPS_PROXY) : undefined;
const target = 'https://primo-poker-server-staging.alabamamike.workers.dev/api/';
const paths = ['health', 'lobby/tables?limit=10', 'tables', 'monitoring/summary'];
function run(index) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const req = require('node:https').get(target + paths[index % paths.length], { agent }, res => {
      res.on('error', reject);
      res.on('end', () => resolve([res.statusCode, Date.now() - started]));
      res.resume();
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(Error('Read timeout')));
  });
}
(async () => {
  for (const concurrency of [4, 12, 24]) {
    const samples = [];
    for (let r = 0; r < 3; r++)
      samples.push(...(await Promise.all(Array.from({ length: concurrency }, (_, i) => run(i)))));
    const ms = samples.map(x => x[1]).sort((a, b) => a - b);
    const errors = samples.filter(x => x[0] !== 200).length;
    console.log({
      concurrency,
      requests: samples.length,
      errors,
      p50: ms[Math.floor(ms.length / 2)],
      p95: ms[Math.floor(ms.length * 0.95)],
    });
    assert.equal(errors, 0);
  }
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
