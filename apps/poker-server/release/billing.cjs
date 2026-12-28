// Only this GitHub job reads account billing history. Never pass raw provider
// records, URLs, credentials or provider error bodies to D1 or workflow logs.
const { isDeepStrictEqual } = require('node:util');

function check(condition, message) {
  if (!condition) throw new BillingError(message);
}
class BillingError extends Error {}

function minor(amount, decimals) {
  const n = amount * 10 ** decimals;
  check(
    typeof amount === 'number' &&
      Number.isSafeInteger(Math.round(n)) &&
      Math.abs(n - Math.round(n)) < 1e-6,
    'Invalid billing amount'
  );
  return Math.round(n);
}

function summarize(records, now) {
  const start = new Date(now);
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 12);
  const months = {};
  for (let i = 0; i < 13; i++) {
    months[start.toISOString().slice(0, 7)] = { lines: [], excluded: 0 };
    start.setUTCMonth(start.getUTCMonth() + 1);
  }
  const seen = new Map();
  for (const row of records) {
    const time = Date.parse(row.occurred_at);
    check(Number.isFinite(time) && time <= now, 'Invalid billing date');
    const month = months[new Date(time).toISOString().slice(0, 7)];
    if (!month) continue;
    const status = row.status?.toLowerCase();
    // Payments can refer to the same invoice. Count only issued invoices,
    // preserving signed amounts and keeping different currencies separate.
    if (
      row.type?.toLowerCase() !== 'invoice' ||
      !['closed', 'settled', 'paid', 'open', 'unpaid', 'past_due'].includes(status)
    ) {
      month.excluded++;
      continue;
    }
    const currency = row.currency?.toUpperCase();
    check(
      typeof row.invoice_id === 'string' && row.invoice_id && /^[A-Z]{3}$/.test(currency),
      'Invalid invoice fields'
    );
    const decimals = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits;
    const amount = minor(row.amount, decimals);
    const remaining = minor(row.amount_to_pay, decimals);
    const item = { time, currency, status, amount, remaining };
    if (seen.has(row.invoice_id)) {
      check(isDeepStrictEqual(seen.get(row.invoice_id), item), 'Conflicting invoices');
      continue;
    }
    seen.set(row.invoice_id, item);
    let line = month.lines.find(x => x.currency === currency && x.status === status);
    if (!line) {
      line = { currency, decimals, status, count: 0, amount: 0, remaining: 0 };
      month.lines.push(line);
    }
    line.count++;
    line.amount += amount;
    line.remaining += remaining;
    check(
      Number.isSafeInteger(line.amount) && Number.isSafeInteger(line.remaining),
      'Invoice total overflow'
    );
  }
  return months;
}

async function reconcile(request, production, now = Date.now()) {
  const bindings = async suffix =>
    (await request('/workers/scripts/primo-poker-server' + suffix + '/settings')).result.bindings;
  const target = (list, name) => {
    const id = list.find(x => x.type === 'd1' && x.name === 'DB')?.id;
    check(
      id && list.find(x => x.name === 'ENVIRONMENT')?.text === name,
      'Invalid environment binding'
    );
    return id;
  };
  const stage = target(await bindings('-staging'), 'staging');
  const prod = target(await bindings(''), 'production');
  check(stage !== prod, 'Shared database binding');
  const records = [];
  const ids = new Set();
  for (let page = 1; ; page++) {
    check(page <= 100, 'Billing history page limit exceeded');
    const response = await request('/billing/history?page=' + page + '&per_page=50');
    const info = response.result_info ?? {};
    const rows = response.result;
    const size = info.per_page ?? 50;
    check(
      response.success &&
        Array.isArray(rows) &&
        (info.page ?? page) === page &&
        Number.isInteger(size) &&
        size > 0 &&
        rows.length <= size,
      'Invalid billing history page'
    );
    for (const row of rows) {
      check(row.id && !ids.has(row.id), 'Unstable billing history pagination');
      ids.add(row.id);
      records.push(row);
    }
    if (rows.length < size || records.length === info.total_count) {
      check(
        (info.total_count ?? records.length) === records.length &&
          (info.total_pages ?? page) <= page,
        'Incomplete billing history'
      );
      break;
    }
  }
  const months = JSON.stringify(summarize(records, now));
  for (const db of production ? [stage, prod] : [stage]) {
    const query = async (sql, params = []) => {
      const r = await request('/d1/database/' + db + '/query', { sql, params });
      check(r.success && r.result?.[0]?.success, 'Billing database query failed');
      return r.result[0].results;
    };
    await query(
      'INSERT INTO ops_billing(id,collected,months) VALUES(1,?,?) ' +
        'ON CONFLICT(id) DO UPDATE SET collected=excluded.collected, months=excluded.months ' +
        'WHERE excluded.collected>=ops_billing.collected',
      [now, months]
    );
    const [stored] = await query('SELECT collected,months FROM ops_billing WHERE id=1');
    check(stored?.collected === now && stored.months === months, 'Billing readback failed');
    console.log(
      'Verified Cloudflare billing snapshot in ' + (db === stage ? 'staging' : 'production')
    );
  }
}

async function run(target, env) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_ANALYTICS_API_TOKEN: analytics,
    CLOUDFLARE_BILLING_API_TOKEN: billing,
    CLOUDFLARE_D1_API_TOKEN: db,
  } = env;
  check(account && analytics && billing && db, 'Missing reconciliation credentials');
  check(['stage', 'production'].includes(target), 'Specify stage or production');
  await reconcile(async (path, body) => {
    const kind = path.startsWith('/billing/') ? 'billing' : body ? 'database' : 'settings';
    const token = { billing, database: db, settings: analytics }[kind];
    const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + account + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    check(r.ok, 'Cloudflare ' + kind + ' HTTP ' + r.status);
    return r.json();
  }, target === 'production');
}
module.exports = { summarize, reconcile, run };
if (require.main === module)
  run(process.argv[2], process.env).catch(e => {
    console.error(e instanceof BillingError ? e.message : 'Billing reconciliation failed');
    process.exitCode = 1;
  });
