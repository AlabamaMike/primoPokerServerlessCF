// Release checks return timings and pass/fail only. Never persist or print
// identity sets, restore points, wallet data or staff credentials.
const { createHash } = require('node:crypto');
const { activeRelease } = require('./rollout.cjs');
const drill = require('./restore-drill.cjs');
const { inspect } = require('./recovery.cjs');

async function rehearsal(request, base) {
  const recovery = await drill(
    req => request({ ...req, body: JSON.stringify(req.body) }),
    base,
    drill.schema()
  );
  console.log('PASS scratch D1 Time Travel, relational integrity and cleanup', recovery);
  await inspect(
    async (path, body) =>
      request({
        method: body ? 'POST' : 'GET',
        path: base + path,
        body: JSON.stringify(body),
      }),
    true
  );
}

function validateEvidence(row, now = Date.now()) {
  const fresh = (t, minutes) =>
    Number.isSafeInteger(t) && t > 0 && t <= now && now - t <= minutes * 60000;
  if (!fresh(row?.d1, 2160) || !fresh(row?.objects, 2160))
    throw Error('Missing or stale recovery points');
  if (!fresh(row.created, 90)) throw Error('Missing or stale operations snapshot');
  const critical = new Set([
    'Wallet unavailable',
    'Directory unavailable',
    'Tournament progression stalled',
    'Check inactive running tables',
    'Wallet safety hold active',
    'Wallet reconciliation mismatch',
    'Wallet operation pending over five minutes',
  ]);
  const report = JSON.parse(row.summary);
  if (
    JSON.parse(row.alerts).some(a => critical.has(a)) ||
    report?.history?.anomalies !== 0 ||
    !Number.isSafeInteger(report.gross) ||
    !Number.isSafeInteger(report.held) ||
    report.gross < report.held ||
    report.held < 0
  )
    throw Error('Resolve operational integrity alerts before promotion');
}

async function evidence(query) {
  const [row] = await query(`SELECT created,alerts,summary,
    (SELECT max(checked) FROM ops_recovery WHERE verified=1 AND length(bookmark)>0) d1,
    (SELECT max(objects_checked) FROM ops_recovery WHERE length(wallet)>0 AND length(directory)>0) objects
    FROM ops_snapshot ORDER BY hour DESC LIMIT 1`);
  validateEvidence(row);
  if ((await query('PRAGMA foreign_key_check')).length) throw Error('D1 foreign key failure');
}

// Keyset pagination tolerates concurrent registrations. Compare membership
// instead of counts so additions cannot mask a missing account.
async function identitySets(query) {
  const sets = [];
  for (const [table, columns] of [
    ['players', 'id'],
    ['staff_accounts', 'id,role,expires_at'],
    ['poker_clubs', 'id'],
  ]) {
    const set = new Set();
    let cursor;
    for (;;) {
      const rows = await query(
        `SELECT ${columns} FROM ${table} ${cursor ? 'WHERE id>?' : ''} ORDER BY id LIMIT 1000`,
        cursor ? [cursor] : []
      );
      for (const row of rows) {
        if (!row.id || (cursor && row.id <= cursor)) throw Error('Invalid release identity result');
        cursor = row.id;
        set.add(createHash('sha256').update(JSON.stringify(row)).digest('hex'));
      }
      if (rows.length < 1000) break;
    }
    sets.push(set);
  }
  return sets;
}

async function promotionGuard(request, base, version, query) {
  const path = base + '/workers/scripts/primo-poker-server';
  const get = async path => (await request({ method: 'GET', path })).result;
  const previousBuild = await activeRelease(get, path, version, true);
  await evidence(query);
  const before = await identitySets(query);
  console.log('PASS production recovery freshness, operations and compatible rollback target');
  return {
    previousBuild,
    async verify() {
      await evidence(query);
      const after = await identitySets(query);
      for (const [index, group] of before.entries())
        for (const key of group)
          if (!after[index].has(key)) throw Error('Production identity check failed');
      console.log('PASS preserved player IDs, staff roles and clubs with valid foreign keys');
    },
  };
}

module.exports = { rehearsal, promotionGuard, identitySets, validateEvidence };
