const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const WebSocket = require('ws');

module.exports = async function progressionCases({ api, host, agent, a, b, play }) {
  const mine = 'players/me/progression',
    base = 'profiles/me',
    peer = 'profiles/' + b.id;
  const pin = (u, ids, status = 200) =>
    api(base + '/badges', u.token, { badgeIds: ids }, status, 'PUT');
  const profile = (u, data) => api(base, u.token, data, 200, 'PUT');
  const prefs = 'notifications/preferences';
  const catalog = await api('achievements');
  assert(catalog.achievements.length >= 15 && catalog.maxFeatured === 3);
  await api(mine, null, null, 401);
  await api(base + '/badges', null, null, 204, 'OPTIONS');
  const empty = await api(mine, a.token);
  assert.equal(empty.level, 1);
  assert.equal(empty.xp, 0);
  assert.equal(empty.xpToNextLevel, 100);
  assert.equal(empty.unlockedCount, 0);
  assert.equal((await pin(b, ['first-hand'], 409)).code, 'BADGE_LOCKED');
  assert.equal((await pin(b, ['unknown'], 400)).code, 'INVALID_BADGES');
  await api(base + '/badges', b.token, { badgeIds: [], xp: 100000 }, 400, 'PUT');
  const settings = await api(prefs, b.token);
  const old = { ...settings.inApp };
  delete old.progression;
  await api(prefs, b.token, { ...settings, inApp: { ...old, progression: false } });
  assert.equal((await api(prefs, b.token, { ...settings, inApp: old })).inApp.progression, false);
  const socket = new WebSocket(
    host.replace(/^http/, 'ws') + '/api/notifications/socket',
    ['primo.notifications.v1', a.token],
    { agent, handshakeTimeout: 12000 }
  );
  const updates = [];
  socket.on('message', m => updates.push(JSON.parse(m)));
  socket.on('error', () => {});
  const until = async check => {
    for (let n = 0; n < 100; n++) {
      if (check()) return;
      await sleep(100);
    }
    throw Error('Missing progression socket update');
  };
  try {
    await until(() => updates.some(m => m.type === 'notification_sync'));
    await play();
    await until(() =>
      updates.some(m =>
        m.items?.some(i => i.kind === 'progression' && i.detail.badges.includes('first-hand'))
      )
    );
  } finally {
    socket.terminate();
  }
  const notifications = async u =>
    (await api('notifications', u.token)).items.filter(i => i.kind === 'progression');
  assert.equal(
    (await notifications(a)).filter(i => i.detail.badges.includes('first-hand')).length,
    1
  );
  assert.equal((await notifications(b)).length, 0);
  await api(prefs, b.token, settings);
  const progress = await api(mine, b.token);
  assert.equal(progress.totals.cashHands, 2);
  assert.equal(progress.xp, 10 + 5 * progress.totals.cashWins);
  assert.equal(progress.milestones.find(m => m.metric === 'cashHands').remaining, 8);
  assert.deepEqual(await api(mine, b.token), progress);
  assert.equal((await api(base + '/achievements', b.token)).length, progress.unlockedCount);
  const legacy = await api(base + '/achievement-progress', b.token);
  assert(Date.parse(legacy.find(x => x.achievementId === 'first-hand').unlockedAt));
  assert.deepEqual(await api(peer + '/achievements'), []);
  assert.equal((await pin(b, ['first-hand', 'first-hand'], 400)).code, 'INVALID_BADGES');
  await pin(b, ['first-hand', 'ten-hands', 'first-win', 'league-debut'], 400);
  await pin(b, ['first-hand', 'ten-hands'], 409);
  await pin(a, ['first-hand'], 404);
  assert.deepEqual((await pin(b, ['first-hand'])).featuredBadgeIds, ['first-hand']);
  const badges = await api(peer + '/achievements');
  assert.deepEqual(badges, [catalog.achievements.find(x => x.id === 'first-hand')]);
  assert.deepEqual((await api(peer)).featuredBadgeIds, ['first-hand']);
  assert.equal((await api(peer)).xp, undefined);
  await profile(b, { isPublic: false });
  await api(peer + '/achievements', a.token, null, 404);
  await profile(b, { isPublic: true, featuredBadgeIds: ['season-champion'] });
  assert.deepEqual((await api(peer)).featuredBadgeIds, ['first-hand']);
  await pin(b, []);
  assert.deepEqual(await api(peer + '/achievements'), []);
  await pin(b, ['first-hand']);
  await api(base, b.token, null, 204, 'DELETE');
  await api(peer + '/achievements', null, null, 404);
  await profile(b, { isPublic: true });
  assert.deepEqual(await api(peer + '/achievements'), []);
  assert.deepEqual(await api(mine, b.token), progress);
  console.log(
    'PASS private progression, earned-only badges, profile deletion, live unlock and notification opt-out'
  );
};
