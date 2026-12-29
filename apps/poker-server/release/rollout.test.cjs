const assert = require('node:assert/strict');
const test = require('node:test');
const { activeRelease, waitForRollout } = require('./rollout.cjs');

test('uses the deployed version after a rollback and fails closed on an unexpected ID', async () => {
  const get = async path => {
    assert.equal(path, '/staging/versions/prior');
    return { id: 'prior', resources: { bindings: [{ name: 'VERSION', text: 'previous' }] } };
  };
  assert.equal(await activeRelease(get, '/staging', 'prior'), 'previous');
  await assert.rejects(
    activeRelease(() => get('/staging/versions/prior'), '/staging', 'other'),
    /Unknown active/
  );
});

test('a late old edge resets the stability window', async () => {
  let clock = 0;
  const advance = async ms => {
    clock += ms;
  };
  await waitForRollout(
    async () => clock !== 17000,
    advance,
    () => clock
  );
  assert.equal(clock, 38000);
});

test('a missing route times out and unexpected failures propagate immediately', async () => {
  let clock = 0;
  const advance = async ms => {
    clock += ms;
  };
  await assert.rejects(
    waitForRollout(
      async () => false,
      advance,
      () => clock
    ),
    /stabilize/
  );
  assert.equal(clock, 90000);
  await assert.rejects(
    waitForRollout(async () => {
      throw Error('invalid status');
    }, advance),
    /invalid status/
  );
});
