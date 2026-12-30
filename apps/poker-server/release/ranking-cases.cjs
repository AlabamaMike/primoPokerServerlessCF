const assert = require('node:assert/strict');
module.exports = async function rankingCases({ host, api, spec, extraUser }) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(
      new URL(host).hostname
    )
  );
  for (const suffix of ['', '/seasons', '/me', '/visibility']) {
    const method = suffix === '/visibility' ? 'post' : 'get';
    const path = 'rankings' + suffix;
    assert(spec.paths['/api/' + path][method].security[0].bearerAuth);
    await api(path, null, null, 204, 'OPTIONS');
    await api(path, null, method === 'post' ? {} : null, 401);
  }
  const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, extraUser));
  const list = async () => api('rankings?limit=50', b.token);
  const mine = async () => api('rankings/me', a.token);
  const catalog = await api('rankings/seasons', a.token);
  const season = catalog.seasons[0].id;
  assert.equal(catalog.seasons[0].state, 'active');
  assert.equal(catalog.rules.cash.required, 10);
  const share = (visible, status = 200) =>
    api('rankings/visibility', a.token, { season, visible }, status);
  const profile = isPublic =>
    api('profiles/me', a.token, { displayName: 'League Test', isPublic }, 200, 'PUT');
  assert.equal((await share(true, 409)).code, 'PUBLIC_PROFILE_REQUIRED');
  assert.equal((await mine()).rating, 1000);
  assert.equal((await mine()).optedIn, false);
  for (const bad of [
    '?ladder=all',
    '?limit=0',
    '?limit=51',
    '?offset=-1',
    '?limit=2&limit=3',
    '?season=bad',
    '/me?playerId=' + a.id,
  ]) {
    assert.equal((await api('rankings' + bad, b.token, null, 400)).code, 'INVALID_RANKING_INPUT');
  }
  assert.equal((await api('rankings?season=1900-Q1', b.token, null, 404)).code, 'SEASON_NOT_FOUND');
  await api('rankings/visibility', b.token, { season, visible: true, playerId: a.id }, 400);
  const config = {
    name: 'Ladder ' + crypto.randomUUID().slice(0, 6),
    gameType: 'texas_holdem',
    gameFormat: 'cash',
    bettingStructure: 'no_limit',
    maxPlayers: 2,
    minBuyIn: 20,
    maxBuyIn: 200,
    smallBlind: 1,
    bigBlind: 2,
  };
  async function hand(peer, isPrivate) {
    const { tableId } = await api('tables', peer.token, { ...config, isPrivate });
    const path = 'tables/' + tableId;
    const seats = [];
    try {
      for (const u of [a, peer]) {
        await api(path + '/join', u.token, { buyIn: 100 });
        seats.push(u);
      }
      await api(path + '/action', a.token, { action: 'fold' });
    } finally {
      await Promise.all(seats.map(u => api(path + '/leave', u.token, {})));
    }
  }
  await hand(b, true);
  assert.equal((await mine()).games, 0);
  await profile(true);
  await share(true);
  await hand(b, false);
  const first = await mine();
  assert.equal(first.games, 1);
  assert.equal(first.remainingOpponents, 2);
  assert.equal(first.rank, null);
  assert(!(await list()).entries.some(r => r.playerId === a.id));
  for (const u of [c, d, b, c, d, b, c, d, b]) await hand(u, false);
  const own = await mine();
  assert(own.qualified && own.rank > 0);
  assert.equal(own.rating, 998);
  assert.equal(own.tier, 'silver');
  assert.equal(own.recentRatings.length, 10);
  const board = await api('rankings?limit=1&offset=' + (own.rank - 1), b.token);
  assert.equal(board.entries[0].rank, own.rank);
  const row = (await list()).entries.find(r => r.playerId === a.id);
  assert(row && row.displayName === 'League Test' && row.rating === own.rating);
  assert.deepEqual(Object.keys(row).sort(), [
    'displayName',
    'games',
    'playerId',
    'rank',
    'rating',
    'tier',
  ]);
  assert.equal((await api('rankings/me?ladder=tournament', a.token)).games, 0);
  await profile(false);
  assert(!(await list()).entries.some(r => r.playerId === a.id));
  await profile(true);
  assert.deepEqual(await share(false), { season, visible: false });
  assert(!(await list()).entries.some(r => r.playerId === a.id));
  assert.equal((await mine()).rank, null);
  const wallets = await Promise.all([a, b, c, d].map(u => api('wallet/balance', u.token)));
  assert.equal(
    wallets.reduce((s, w) => s + w.balance, 0),
    40000
  );
  assert(wallets.every(w => !w.pending));
  console.log(
    'PASS ranked public cash hands, qualification, stake normalization, paging, private exclusion, opt-in, privacy reversal and 40000 chips conserved'
  );
};
