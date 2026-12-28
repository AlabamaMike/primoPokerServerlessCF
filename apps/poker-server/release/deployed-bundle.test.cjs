const { createHash } = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const deployed = require('./deployed-bundle.cjs');
test('release verification compares the complete module and rejects missing or unreadable content', async () => {
  const sha = createHash('sha256').update('bundle').digest('hex');
  const response = (source, field = 'backend.mjs') => {
    const form = new FormData();
    form.append(field, new Blob([source], { type: 'application/javascript+module' }), field);
    return new Response(form);
  };
  assert(await deployed(response('bundle'), sha));
  assert(await deployed(response('bundle', 'console.mjs'), sha, 'console.mjs'));
  assert(!(await deployed(response('other'), sha)));
  assert(!(await deployed(response('bundle'), sha.slice(0, 12) + '0'.repeat(52))));
  await assert.rejects(deployed(response('bundle', 'other.mjs'), sha), /Missing/);
  await assert.rejects(deployed(new Response(null, { status: 403 }), sha), /Could not read/);
});
