const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const { test } = require('node:test');
const { api, expect } = require('./capacity.cjs');
const { withRecoveryDeadline } = require('./endurance-policy.cjs');

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const ws = Object.assign(new EventEmitter(), { pendingReplies: 0, send: t.mock.fn() });
  const expired = t.mock.fn();
  return { ws, expired, tick: ms => t.mock.timers.tick(ms) };
}

function clean(ws) {
  assert.equal(ws.pendingReplies, 0);
  assert.equal(ws.listenerCount('message'), 0);
  assert.equal(ws.listenerCount('close'), 0);
}

test('stalled parallel reads are aborted three seconds from close, including setup time', async t => {
  const { ws, expired, tick } = fixture(t);
  const aborted = [];
  t.mock.method(
    global,
    'fetch',
    (url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted.push(url.split('/api/')[1]);
          reject(signal.reason);
        });
      })
  );
  const at = Date.now();
  tick(100);
  const recovery = withRecoveryDeadline(at, expired, async signal => {
    tick(1200);
    await Promise.all([
      api('matchmaking', null, undefined, signal),
      api('wallet/balance', null, undefined, signal),
      expect({ ws }, 'state_sync_response', 'sync', signal),
    ]);
    assert.fail('late reads cannot authorize a retry');
  });
  tick(1699);
  assert.equal(expired.mock.callCount(), 0);
  assert.equal(ws.pendingReplies, 1);
  tick(1);
  assert.equal(expired.mock.callCount(), 1);
  assert.deepEqual(aborted, ['matchmaking', 'wallet/balance']);
  clean(ws);
  await assert.rejects(recovery, /three seconds/);
  assert.equal(ws.send.mock.callCount(), 1);
});

test('handshake and retry waits use only the remaining budget and ignore late replies', async t => {
  const { ws, expired, tick } = fixture(t);
  for (const reply of ['connection_established', 'join_table_success']) {
    const recovery = withRecoveryDeadline(Date.now(), expired, async signal => {
      tick(2900);
      await expect({ ws }, reply, reply === 'join_table_success' ? 'join' : undefined, signal);
    });
    tick(100);
    await assert.rejects(recovery, /three seconds/);
    clean(ws);
    assert.equal(ws.emit('message', JSON.stringify({ type: reply })), false);
  }
  assert.equal(expired.mock.callCount(), 2);
  assert.equal(ws.send.mock.callCount(), 1);
});

test('timeout stops a noncooperative read and blocks sends even if it later completes', async t => {
  const { ws, expired, tick } = fixture(t);
  const read = Promise.withResolvers();
  let late;
  const recovery = withRecoveryDeadline(Date.now(), expired, signal => {
    late = read.promise.then(() => expect({ ws }, 'join_table_success', 'join', signal));
    return late;
  });
  tick(3000);
  await assert.rejects(recovery, /three seconds/);
  read.resolve();
  await assert.rejects(late, /three seconds/);
  assert.equal(ws.send.mock.callCount(), 0);
  clean(ws);
});

test('a failed read cancels sibling waits and clears the deadline', async t => {
  const { ws, expired, tick } = fixture(t);
  await assert.rejects(
    withRecoveryDeadline(Date.now(), expired, signal =>
      Promise.all([
        expect({ ws }, 'state_sync_response', 'sync', signal),
        Promise.reject(Error('seat unavailable')),
      ])
    ),
    /seat unavailable/
  );
  clean(ws);
  tick(30000);
  assert.equal(expired.mock.callCount(), 0);
});

test('successful recovery removes the timeout and socket reply listeners', async t => {
  const { ws, expired, tick } = fixture(t);
  const recovery = withRecoveryDeadline(Date.now(), expired, async signal => {
    await expect({ ws }, 'state_sync_response', 'sync', signal);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  });
  tick(2999);
  ws.emit('message', JSON.stringify({ type: 'state_sync_response' }));
  assert.equal(await recovery, 2999);
  tick(30000);
  clean(ws);
  assert.equal(expired.mock.callCount(), 0);
});

test('an expired deadline cannot start work or authorize a retry before the timer fires', async t => {
  const { expired } = fixture(t);
  const start = t.mock.fn();
  await assert.rejects(withRecoveryDeadline(Date.now() - 3000, expired, start), /three seconds/);
  assert.equal(start.mock.callCount(), 0);
  const retry = t.mock.fn();
  await assert.rejects(
    withRecoveryDeadline(Date.now(), expired, async (_, guard) => {
      t.mock.timers.setTime(Date.now() + 3000);
      guard();
      retry();
    }),
    /three seconds/
  );
  assert.equal(retry.mock.callCount(), 0);
  assert.equal(expired.mock.callCount(), 2);
});
