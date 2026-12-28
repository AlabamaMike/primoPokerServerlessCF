const test = require('node:test');
const assert = require('node:assert/strict');
const promote = require('./rollback.cjs');
function setup() {
  const live = { observer: 'old', server: 'old', admin: 'old' };
  const queue = [];
  async function request({ path, method, body }) {
    const name = path.split('/').at(-2);
    assert(name in live);
    if (method === 'GET')
      return {
        result: { deployments: [{ versions: [{ version_id: live[name], percentage: 100 }] }] },
      };
    assert.equal(method, 'POST');
    assert.equal(JSON.parse(body).versions[0].version_id, 'old');
    queue.push(name);
    live[name] = 'old';
    return { success: true };
  }
  const targets = Object.keys(live).map(name => ({
    name,
    before: live[name],
    upload: async () => {
      live[name] = 'new';
    },
    matches: async () => live[name] === 'new',
  }));
  return {
    live,
    queue,
    run: (verify, guard = async () => true) => promote(request, '/test', targets, verify, guard),
  };
}
test('failed post-deployment health restores the exact previous versions in reverse order', async () => {
  const { queue, run } = setup();
  await assert.rejects(
    run(() => {
      throw Error('unhealthy');
    }),
    /restored/
  );
  assert.deepEqual(queue, ['admin', 'server', 'observer']);
});
test('promotion respects concurrent changes and enrollment safety guard', async () => {
  for (const concurrent of [true, false]) {
    const { queue, run, live } = setup();
    await assert.rejects(
      run(
        () => {
          if (concurrent) live.admin = 'different';
          throw Error('unhealthy');
        },
        async () => concurrent
      ),
      /Operator review/
    );
    assert.deepEqual(queue, []);
  }
  const { queue, run } = setup();
  await run(() => {});
  assert.deepEqual(queue, []);
});
