const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readFileSync } = require('node:fs');
const { summarize, reconcile, run } = require('./billing.cjs');
const now = Date.parse('2026-02-20T10:00:00Z');
const invoice = {
  id: 'private-entry',
  invoice_id: 'private-invoice',
  description: 'private description',
  hosted_invoice_url: 'https://private',
  type: 'invoice',
  status: 'CLOSED',
  currency: 'usd',
  amount: 0.1,
  amount_to_pay: 0,
  occurred_at: '2026-02-01T00:00:00Z',
};
test('UTC invoice history counts issued invoices once, preserves signs and separates currencies', () => {
  const months = summarize(
    [
      invoice,
      { ...invoice, id: 'copy' },
      { ...invoice, invoice_id: 'b', amount: 0.2 },
      { ...invoice, invoice_id: 'c', amount: -0.01 },
      { ...invoice, invoice_id: 'd', status: 'SETTLED', currency: 'JPY', amount: 17 },
      { ...invoice, type: 'payment' },
      { ...invoice, status: 'void' },
      {
        ...invoice,
        invoice_id: 'e',
        status: 'open',
        amount_to_pay: 0.1,
        occurred_at: '2026-02-01T00:00:00+05:00',
      },
      { ...invoice, occurred_at: '2025-01-31T23:59:59Z' },
    ],
    now
  );
  assert.equal(Object.keys(months).length, 13);
  assert.deepEqual(months['2026-02'], {
    lines: [
      { currency: 'USD', decimals: 2, status: 'closed', amount: 29, remaining: 0, count: 3 },
      { currency: 'JPY', decimals: 0, status: 'settled', amount: 17, remaining: 0, count: 1 },
    ],
    excluded: 2,
  });
  assert.equal(months['2026-01'].lines[0].remaining, 10);
  assert.deepEqual(months['2025-02'].lines, []);
  assert(!JSON.stringify(months).includes('private'));
  for (const patch of [
    { amount: 1.234 },
    { amount: 2 },
    { currency: '=1' },
    { occurred_at: 'bad' },
    { invoice_id: null },
  ])
    assert.throws(() => summarize([invoice, { ...invoice, ...patch }], now));
});

function fixture() {
  const dbs = {},
    calls = [];
  for (const name of ['staging', 'production']) {
    const db = (dbs[name] = new DatabaseSync(':memory:'));
    const sql = readFileSync('../migrations/0014_cloudflare_billing.sql', 'utf8');
    db.exec(sql);
    db.exec(sql);
  }
  const request = async (path, body) => {
    calls.push(path);
    if (path.endsWith('/settings')) {
      const name = path.includes('-staging') ? 'staging' : 'production';
      return {
        result: {
          bindings: [
            { name: 'ENVIRONMENT', text: name },
            { name: 'DB', type: 'd1', id: name },
          ],
        },
      };
    }
    if (path.includes('/billing/history')) {
      const page = Number(new URL('https://example.com' + path).searchParams.get('page'));
      return {
        success: true,
        result_info: { page, per_page: 1 },
        result:
          page === 1
            ? [invoice]
            : page === 2
              ? [{ ...invoice, id: 'two', invoice_id: 'other' }]
              : [],
      };
    }
    const db = dbs[path.split('/')[3]];
    const results = db.prepare(body.sql).all(...body.params);
    return { success: true, result: [{ success: true, results }] };
  };
  const stored = name =>
    dbs[name].prepare('SELECT json_extract(months,?) data FROM ops_billing').get('$."2026-02"')
      ?.data;
  return { calls, request, stored };
}
test('all pages precede an atomic and repeatable write with verified stage before production', async () => {
  const { request, stored, calls } = fixture();
  await reconcile(request, false, now);
  assert.equal(stored('production'), undefined);
  await reconcile(request, true, now + 1);
  assert.equal(stored('staging'), stored('production'));
  assert.equal(JSON.parse(stored('production')).lines[0].amount, 20);
  assert.deepEqual(
    calls.slice(-4).map(x => x.split('/')[3]),
    ['staging', 'staging', 'production', 'production']
  );
});
test('partial imports, overlapping pages, stale runs and bad stage readback fail before production', async () => {
  const { request, stored, calls } = fixture();
  await reconcile(request, false, now);
  const previous = stored('staging');
  for (const response of [
    { success: false },
    { success: true, result: [invoice] },
    { success: true, result_info: { total_count: 3 }, result: [] },
  ]) {
    await assert.rejects(
      reconcile(
        (path, b) => (path.includes('?page=2') ? response : request(path, b)),
        true,
        now + 1
      )
    );
    assert.equal(stored('staging'), previous);
  }
  await assert.rejects(reconcile(request, true, now - 1), /readback/);
  await assert.rejects(
    reconcile(
      (path, b) =>
        b?.sql.startsWith('SELECT')
          ? { success: true, result: [{ success: true, results: [] }] }
          : request(path, b),
      true,
      now + 1
    ),
    /readback/
  );
  assert(!calls.some(x => x.includes('/production/query')));
  await assert.rejects(run('production', {}), /credentials/);
});
test('billing credential is confined to history reads', async t => {
  const { request, stored } = fixture();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = url.split('/accounts/unit')[1];
    const token = path.startsWith('/billing/') ? 'bill' : path.startsWith('/d1/') ? 'db' : 'read';
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.redirect, 'error');
    const response = await request(path, init.body && JSON.parse(init.body));
    if (path.includes('/billing/'))
      response.result = response.result.map(x => ({
        ...x,
        occurred_at: new Date(Date.now() - 86400000).toISOString(),
      }));
    return Response.json(response);
  });
  await run('stage', {
    CLOUDFLARE_ACCOUNT_ID: 'unit',
    CLOUDFLARE_ANALYTICS_API_TOKEN: 'read',
    CLOUDFLARE_D1_API_TOKEN: 'db',
    CLOUDFLARE_BILLING_API_TOKEN: 'bill',
  });
  assert.equal(stored('production'), undefined);
});
