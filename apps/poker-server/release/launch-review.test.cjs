const test = require('node:test');
const assert = require('node:assert/strict');
const mod = { exports: {} };
const bundle = require('esbuild').buildSync({
  entryPoints: ['../src/launch-checks.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
});
new Function('module', bundle.outputFiles[0].text)(mod);
const { checks, verdict } = mod.exports;
const now = Date.now();
const good = {
  releaseVerified: true,
  administrators: 1,
  enrolled: 1,
  snapshot: now,
  games: true,
  wallet: true,
  backups: true,
  alerts: [],
  concurrent: 3,
  registered: 10,
  cases: 0,
};
const open = {
  registration: 'open',
  features: { chat: true },
  registrationsPerDay: null,
  concurrentPlayers: null,
};
const live = { version: 'abcdef', policyRevision: 1, proof: 'run1', ...checks(now, open, good) };
test('launch readiness fails closed for missing staff protection, proof, checkpoints and operations', () => {
  assert.deepEqual(live.blockers, []);
  for (const change of [
    { releaseVerified: false },
    { administrators: 0, enrolled: 0 },
    { enrolled: 0 },
    { snapshot: null },
    { snapshot: now + 1 },
    { snapshot: now - 5400001 },
    { wallet: false },
    { games: false },
    { backups: false },
  ])
    assert.equal(checks(now, open, { ...good, ...change }).blockers.length, 1);
  for (const change of [
    { registration: 'invite' },
    { financialFreeze: true },
    { concurrentPlayers: 3 },
    { registrationsPerDay: 10 },
    { maintenance: { start: now, end: now + 1 } },
  ])
    assert.equal(checks(now, { ...open, ...change }, good).blockers.length, 1);
});
test('restricted features, future maintenance, open support and live cost alerts need review', () => {
  const result = checks(
    now,
    { ...open, features: { chat: false }, maintenance: { start: now + 5, end: now + 6 } },
    { ...good, cases: 2, alerts: ['Projected budget exceeded'] }
  );
  assert.equal(result.warnings.length, 4);
  assert.equal(result.blockers.length, 0);
});
test('approval binds the current run, version, policy, alerts and 24-hour window', () => {
  const ready = { ...live, decision: 'ready', created: now };
  assert.equal(verdict(now, live), 'pending');
  assert.equal(verdict(now, live, ready), 'ready');
  assert.equal(verdict(now, live, { ...ready, decision: 'hold' }), 'hold');
  assert.equal(verdict(now, { ...live, blockers: ['wallet'] }, ready), 'blocked');
  assert.equal(verdict(now + 86400000, live, ready), 'expired');
  for (const change of [
    { proof: 'run2' },
    { version: 'next' },
    { policyRevision: 2 },
    { warnings: ['new'] },
  ])
    assert.equal(verdict(now, { ...live, ...change }, ready), 'expired');
});
