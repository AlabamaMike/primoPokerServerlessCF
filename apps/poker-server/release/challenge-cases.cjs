const assert = require('node:assert/strict');

module.exports = async function challengeCases({ api, extraUser, spec }) {
  const path = 'players/me/challenges',
    select = 'profiles/me/cosmetics',
    mine = 'profiles/me';
  for (const [key, method] of [
    ['challenges', 'get'],
    [path, 'get'],
    [select, 'put'],
    ['profiles/{id}', 'get'],
  ])
    assert(spec.paths['/api/' + key][method].responses[200]);
  const catalog = await api('challenges');
  assert.equal(catalog.objectives.length, 9);
  assert.equal(catalog.cosmetics.length, 12);
  assert.equal(new Set(catalog.cosmetics.map(c => c.id)).size, 12);
  assert(catalog.objectives.every(o => o.startsAt < o.endsAt && !('current' in o)));
  await api(path, null, null, 401);
  await api(select, null, {}, 401, 'PUT');
  await api(select, null, null, 204, 'OPTIONS');
  await api(path, null, null, 204, 'OPTIONS');
  const [a, b] = await Promise.all([extraUser(), extraUser()]);
  const board = u => api(path, u.token);
  const equip = (data, status = 200) => api(select, b.token, data, status, 'PUT');
  const profile = data => api(mine, b.token, data, 200, 'PUT');
  const clear = { title: null, frame: null },
    chosen = { title: 'regular', frame: 'ember' };
  const peer = 'profiles/' + b.id;
  const empty = await board(b);
  const start = await api('engagement',b.token);
  assert.equal(start.recent.hands,0);
  assert.equal(start.suggestion,'explore_tables');
  assert.equal((await api('engagement/recap',b.token,{},409)).code,'NO_RECENT_ACTIVITY');
  assert.equal(empty.stars, 0);
  assert.deepEqual(empty.inventory, []);
  assert(
    empty.objectives.every(o => !o.current && o.completedAt === null && o.remaining === o.target)
  );
  await api(path + '?playerId=' + b.id, a.token, null, 400);
  await api('players/' + b.id + '/challenges', a.token, null, 404);
  await api('challenges?time=1', null, null, 400);
  assert.equal((await equip(clear, 404)).code, 'PROFILE_NOT_FOUND');
  assert.equal(
    (await profile({ isPublic: true, equippedCosmetics: chosen })).equippedCosmetics.title,
    null
  );
  assert.equal((await equip(chosen, 409)).code, 'COSMETIC_LOCKED');
  for (const invalid of [
    {},
    { title: 'regular' },
    { ...chosen, title: 'ember' },
    { ...chosen, frame: 'missing' },
    { ...chosen, playerId: a.id },
    { ...chosen, stars: 100 },
    { ...chosen, frame: 1 },
  ])
    assert.equal((await equip(invalid, 400)).code, 'INVALID_COSMETICS');
  // Repeatedly pay one real small blind, winning both hands with the other seat.
  for (let i = 0; i < 2; i++) {
    const { tableId } = await api('tables', a.token, {
      name: 'Challenge ' + crypto.randomUUID().slice(0, 6),
      gameType: 'texas_holdem',
      gameFormat: 'cash',
      bettingStructure: 'no_limit',
      maxPlayers: 2,
      minBuyIn: 20,
      maxBuyIn: 200,
      smallBlind: 1,
      bigBlind: 2,
      isPrivate: true,
      timeBank: 90,
    });
    const table = 'tables/' + tableId;
    const seated = [];
    try {
      for (const user of [a, b]) {
        await api(table + '/join', user.token, { buyIn: 100 });
        seated.push(user);
      }
      if (!i) assert.deepEqual((await board(a)).inventory, []);
      await api(table + '/action', a.token, { action: 'fold' });
    } finally {
      await Promise.all(seated.map(u => api(table + '/leave', u.token, {})));
    }
  }
  const winner = await board(b),
    other = await board(a);
  const earn=()=>api('economy/earn',b.token,{rewardId:'regular'});
  const [receipt,replayed]=await Promise.all([earn(),earn()]);
  assert.deepEqual(receipt,replayed);
  assert.equal(receipt.amount,50);
  assert.equal((await api('economy',b.token)).points,50);
  assert.equal((await api('economy/earn',b.token,{rewardId:'nope'},409)).code,'REWARD_INVALID');
  assert.equal((await api('economy/earn',b.token,{rewardId:'constellation'},409)).code,'REWARD_LOCKED');
  console.log('PASS single reward credit for concurrent challenge claims and rejection of unearned rewards');
  const entry = (report, id) => report.objectives.find(o => o.id === id);
  assert.equal(winner.stars, 2);
  assert.equal(other.stars, 1);
  assert.deepEqual(
    winner.inventory.map(c => c.id),
    ['regular', 'ember']
  );
  assert.equal(entry(winner, 'daily-pots').remaining, 0);
  assert(entry(winner, 'daily-pots').completedAt > 0);
  assert.equal(entry(other, 'daily-pots').current, 0);
  assert.equal(entry(winner, 'weekly-hands').current, 2);
  assert.equal(entry(winner, 'season-days').current, 1);
  assert.equal(entry(winner, 'season-hands').current, 2);
  assert.deepEqual(await board(b), winner);
  assert.deepEqual((await equip(chosen)).equippedCosmetics, chosen);
  assert.deepEqual((await equip(chosen)).equippedCosmetics, chosen);
  await equip({ title: null, frame: 'crown' }, 409);
  await api(select, a.token, chosen, 409, 'PUT');
  await profile({ bio: 'Challenge winner', equippedCosmetics: clear });
  const visible = await api(peer);
  assert.deepEqual(visible.equippedCosmetics, chosen);
  assert(!('inventory' in visible || 'stars' in visible || 'objectives' in visible));
  await profile({ isPublic: false });
  await api(peer, a.token, null, 404);
  assert.deepEqual((await api(mine, b.token)).equippedCosmetics, chosen);
  assert.deepEqual((await equip(clear)).equippedCosmetics, clear);
  await equip(chosen);
  await api(mine, b.token, null, 204, 'DELETE');
  assert.deepEqual((await profile({ isPublic: true })).equippedCosmetics, clear);
  assert.deepEqual(await board(b), winner);
  await api(mine, b.token, null, 204, 'DELETE');
  const notices = (await api('notifications', b.token)).items.filter(i => i.kind === 'progression');
  assert.equal(notices.filter(i => i.detail.cosmeticIds?.includes('ember')).length, 1);
  assert.equal(
    notices.filter(i => i.detail.challengeCompletions?.some(x => x.id === 'daily-deal')).length,
    1
  );
  await require('./engagement-cases.cjs')({api,spec,a,b});
  assert.equal((await api('wallet/balance', b.token)).balance, 10002);
  assert.equal((await api('wallet/balance', a.token)).balance, 9998);
  assert.equal((await api('players/me/progression', b.token)).xp, 20);
  console.log(
    'PASS daily challenge credit, milestone progress, earned-only cosmetics, privacy, clearing, deletion, notices and chip conservation'
  );
};
