const assert = require('node:assert/strict');
module.exports = async function ({ origin, request, staff, admin, register }) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(origin.hostname)
  );
  const a = await register(),
    b = await register();
  const privateText = 'Private support text ' + crypto.randomUUID();
  const submission = {
    category: 'bug',
    area: 'table',
    subject: 'Seat feedback',
    message: privateText,
    rating: 4,
  };
  const preflight = await fetch(new URL('/api/feedback', origin), {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://frontend.example',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
  await request('feedback', null, submission, 401);
  await request('feedback', a, null, 405);
  for (const patch of [
    { category: 'other' },
    { rating: 6 },
    { rating: 2.5 },
    { message: ' ' },
    { area: 'made-up' },
    { release: 'fake' },
    { owner: b.id },
  ]) {
    assert.equal(
      (await request('feedback', a, { ...submission, ...patch }, 400)).code,
      'INVALID_FEEDBACK'
    );
  }
  const opened = await request('feedback', a, submission);
  assert.equal(opened.state, 'open');
  const path = 'cases/' + opened.id;
  assert(JSON.stringify(await request(path, a)).includes(privateText));
  await request(path, b, null, 404);
  assert(JSON.stringify(await staff(path, admin)).includes(privateText));
  for (const q of [
    'from=2022-01-01',
    'to=2099-12-31',
    'to=2026-02-30',
    'from=a&from=b',
    'id=bad',
    'foo=1',
  ])
    await staff('analytics?' + q, admin, null, 400);
  await staff('analytics', admin, {}, 405);
  await request('admin/analytics', a, null, 401);
  const spec = await (await fetch(new URL('/api/openapi.json', origin))).json();
  const contract = spec.paths['/api/feedback'].post;
  assert(contract.security[0].bearerAuth);
  assert.equal(
    contract.requestBody.content['application/json'].schema.properties.rating.maximum,
    5
  );
  const report = await staff('analytics', admin);
  assert.equal(report.daily.length, 14);
  assert(Number.isInteger(report.funnel.verified));
  assert(report.feedback.some(row => row.release === report.version));
  if (origin.hostname !== '127.0.0.1')
    assert(report.releases.some(r => r.release === report.version && r.registrations >= 1));
  assert(
    report.feedback.some(row => row.category === 'bug' && row.area === 'table' && row.rated >= 1)
  );
  assert(report.cohorts.some(c => c.cohort === 'preview' && c.registered >= 3 && c.cash >= 2));
  assert(report.games.some(g => g.format === 'cash' && g.hands > 0));
  assert(report.seats.dealt >= 2 && report.seats.abandoned >= 1 && report.seats.occupancy > 0);
  assert(report.tournaments.some(t => t.completed > 0));
  assert(report.sessions >= 2 && report.handsPerSession >= 1);
  assert(report.daily.at(-1).mau >= report.daily.at(-1).wau);
  for (const value of [a.id, a.username, b.id, opened.id, privateText, submission.subject, a.token])
    assert(!JSON.stringify(report).includes(value));
  const one = await staff('analytics?from=' + report.to + '&to=' + report.to, admin);
  assert.equal(one.daily.length, 1);
  assert.equal(one.funnel.retention[0].rate, null);
  const lastMonth = new Date(Date.parse(report.to) - 30 * 86400000).toISOString().slice(0, 10);
  assert.equal(
    (await staff('analytics?from=' + lastMonth + '&to=' + report.to, admin)).daily.length,
    31
  );
  console.log(
    'PASS beta feedback, case privacy, aggregate analytics, invitation cohorts, seat waits, abandonment, conversion and UTC windows'
  );
};
