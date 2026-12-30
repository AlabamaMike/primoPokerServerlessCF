const assert = require('node:assert/strict');

// Use the two isolated players from the challenge scenario. Each has exactly
// two completed private cash hands, distinct wallets and no other activity.
module.exports = async function engagementCases({ api, spec, a, b }) {
  const root = 'engagement',
    settings = root + '/preferences',
    recap = root + '/recap';
  for (const [path, method] of [
    [root, 'get'],
    [settings, 'post'],
    [recap, 'post'],
  ]) {
    const op = spec.paths['/api/' + path][method];
    assert(op.responses[200] && op.security[0].bearerAuth);
    await api(path, null, null, 204, 'OPTIONS');
    await api(path, null, method === 'post' ? {} : null, 401);
  }
  const get = u => api(root, u.token);
  const prefs = { weeklyGoalDays: 1, weeklyRecap: true };
  for (const invalid of [
    {},
    { ...prefs, weeklyGoalDays: 1.5 },
    { ...prefs, weeklyGoalDays: 0 },
    { ...prefs, weeklyGoalDays: 8 },
    { ...prefs, weeklyRecap: 1 },
    { ...prefs, playerId: b.id },
  ]) {
    assert.equal((await api(settings, a.token, invalid, 400)).code, 'INVALID_ENGAGEMENT_INPUT');
  }
  await api(root + '?player=' + b.id, a.token, null, 400);
  await api(root + '/' + b.id, a.token, null, 404);
  await api(recap, a.token, { player: b.id }, 400);
  const initial = await get(a);
  assert.equal(initial.calendar.length, 28);
  assert.equal(
    initial.calendar.reduce((n, d) => n + d.hands, 0),
    2
  );
  assert.equal(initial.recent.hands, 2);
  assert.equal(initial.goal, null);
  assert.deepEqual(initial.preferences, {
    weeklyGoalDays: null,
    weeklyRecap: false,
    nextRecapAt: null,
  });
  assert(initial.lastHandAt > 0 && initial.lastHandAt <= initial.serverTime);
  assert(initial.streak.currentDays >= 1);
  assert(!/playerId|tableId|username|cards|chips|wallet|netChips/.test(JSON.stringify(initial)));
  const saved = await api(settings, a.token, prefs);
  assert.equal(saved.preferences.nextRecapAt, saved.currentWeek.endsAt);
  assert.equal(saved.goal.met, saved.currentWeek.activeDays >= 1);
  assert.deepEqual((await get(a)).preferences, saved.preferences);
  assert.deepEqual((await get(b)).preferences, initial.preferences);
  const muted = await api('notifications/preferences', b.token);
  muted.inApp.progression = false;
  await api('notifications/preferences', b.token, muted);
  assert.equal((await api(recap, b.token, {}, 409)).code, 'RECAP_DISABLED');
  const inbox = async u =>
    (await api('notifications', u.token)).items.filter(n => n.kind === 'activity_recap');
  const [first, repeat] = await Promise.all([api(recap, a.token, {}), api(recap, a.token, {})]);
  assert.deepEqual(first, repeat);
  assert.equal(first.hands, 2);
  assert.equal(first.automatic, false);
  assert.deepEqual(
    (await inbox(a)).map(n => n.detail),
    [first]
  );
  assert.deepEqual(await inbox(b), []);
  const reset = await api(settings, a.token, { weeklyGoalDays: null, weeklyRecap: false });
  assert.deepEqual(reset.preferences, initial.preferences);
  assert.equal(reset.goal, null);
  assert.equal((await get(a)).preferences.nextRecapAt, null);
  console.log(
    'PASS private engagement calendar, goals, player isolation, recap consent, concurrent duplicate suppression and opt-out'
  );
};
