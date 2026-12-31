const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
module.exports = async function economyCases({ origin, request, staff, roles, register }) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(origin.hostname)
  );
  const { admin, moderator, finance, auditor } = roles;
  const key = () => crypto.randomUUID();
  const [a, b, c] = await Promise.all([register(), register(), register()]);
  const overview = () => staff('economy', admin);
  const change = (body, status = 200) => staff('economy', admin, body, status);
  const account = u => request('economy', u);
  const chips = u => request('wallet/balance', u);
  const reason = 'Isolated staging validation';
  const grant = { action: 'grant', player: a.id, idempotencyKey: key(), points: 500, reason };
  const buy = (u, sku, expectedPoints, idempotencyKey = key(), status = 200) =>
    request('economy/redeem', u, { sku, expectedPoints, idempotencyKey }, status);
  const refund = (u, orderId, idempotencyKey = key(), status = 200) =>
    request('economy/refund', u, { orderId, idempotencyKey }, status);
  const policy = (revision, enabled) => ({
    action: 'policy',
    enabled,
    review: enabled ? 'Staging test only' : null,
    revision,
    reason,
    idempotencyKey: key(),
  });
  for (const u of [moderator, auditor, finance]) {
    await staff('economy', u, null, 403);
    await staff('economy', u, grant, 403);
  }
  await request('economy', null, null, 401);
  await request('economy/redeem', null, null, 204, 'OPTIONS');
  await request('economy', a, grant, 404);
  await request('economy/redeem', a, { ...grant, sku: 'velvet' }, 400);
  const snapshot = await overview();
  assert(snapshot.reconciled);
  assert.equal(snapshot.revenue.checkout, false);
  assert.equal(snapshot.revenue.netCents, 0);
  const baseline = snapshot.flow;
  let rev = snapshot.policy.revision;
  if (snapshot.policy.enabled) rev = (await change(policy(rev, false))).revision;
  assert.equal((await buy(a, 'velvet', 50, key(), 409)).code, 'STORE_PAUSED');
  await change({ ...policy(rev, true), review: null }, 400);
  await change({ ...grant, points: 0.5 }, 400);
  const initial = await change(grant);
  assert.deepEqual(await change(grant), initial);
  await change({ ...grant, points: 100 }, 409);
  assert.equal((await account(a)).points, 500);
  assert.equal((await chips(a)).balance, 10000);
  const allow = policy(rev, true);
  let live = await change(allow);
  assert.deepEqual(await change(allow), live);
  await change(policy(rev, false), 409);
  try {
    await buy(b, 'night-owl', 50, key(), 409);
    await buy(b, 'night-owl', 1, key(), 409);
    await buy(b, 'invalid', 1, key(), 409);
    const id = key();
    const [velvet, second] = await Promise.all([
      buy(a, 'velvet', 50, id),
      buy(a, 'velvet', 50, id),
    ]);
    assert.deepEqual(second, velvet);
    assert.equal(velvet.balance, 450);
    await buy(a, 'night-owl', 50, id, 409);
    await buy(a, 'velvet', 50, key(), 409);
    const pass = await buy(a, 'premium-30', 150);
    const own = await account(a);
    assert(own.premiumUntil > Date.now() + 29 * 86400000);
    assert.equal(own.checkout, false);
    const selected = { title: 'premium-host', frame: 'velvet' };
    const equip = (user, status = 200) =>
      request('profiles/me/cosmetics', user, selected, status, 'PUT');
    await request('profiles/me', a, { isPublic: true }, 200, 'PUT');
    await equip(b, 409);
    await equip(a);
    const peer = () => request('profiles/' + a.id, null);
    const publicData = await peer();
    assert.deepEqual(publicData.equippedCosmetics, selected);
    assert(!/premiumUntil|orderId|points|inventory/.test(JSON.stringify(publicData)));
    await refund(b, pass.orderId, key(), 409);
    const undo = key();
    const returned = await refund(a, pass.orderId, undo);
    assert.deepEqual(await refund(a, pass.orderId, undo), returned);
    assert.equal(returned.amount, 150);
    assert.deepEqual((await peer()).equippedCosmetics, { title: null, frame: 'velvet' });
    assert.equal((await account(a)).points, 450);
    console.log(
      'PASS economy permissions, terms gate, point grants, simultaneous redemptions, premium profile privacy and refund replay'
    );

    await change({ ...grant, player: c.id, idempotencyKey: key(), points: 100 });
    await change({ ...grant, player: b.id, idempotencyKey: key(), points: 150 });
    const membership = await buy(b, 'premium-30', 150);
    assert((await account(b)).premiumUntil > Date.now());
    const ticket = await buy(c, 'entry-100', 100);
    const entry = { ticketId: ticket.orderId };
    const event = async amount =>
      'tournaments/' +
      (
        await request('tournaments', b, {
          name: 'Economy ' + key().slice(0, 6),
          maxPlayers: 2,
          buyIn: amount,
          bigBlind: amount,
          handsPerLevel: 1,
        })
      ).id;
    const wrong = await event(50);
    assert.equal((await request(wrong + '/register', c, entry, 409)).code, 'TICKET_INELIGIBLE');
    await request(wrong + '/cancel', b, {});
    const first = await event(100);
    const next = await event(100);
    assert.equal((await request(first + '/register', c, { ticketId: 'invalid' }, 400)).code, 'INVALID_ENTRY');
    const missing = { ticketId: key() };
    const refused = async (user, body, code) =>
      assert.equal((await request(first + '/register', user, body, 409)).code, code);
    live = await change(policy(live.revision, false));
    await refused(c, entry, 'STORE_PAUSED');
    await refused(c, missing, 'STORE_PAUSED');
    assert.equal((await account(c)).items[0].held, false);
    live = await change(policy(live.revision, true));
    await refused(c, missing, 'TICKET_UNAVAILABLE');
    await refused(b, entry, 'TICKET_UNAVAILABLE');
    assert.equal((await chips(c)).balance, 10000);
    assert.equal((await chips(c)).pending, 0);
    assert.equal((await chips(b)).pending, 0);
    await request(first + '/register', c, entry);
    assert.equal((await chips(c)).balance, 10000);
    assert.equal((await chips(c)).pending, 100);
    assert((await account(c)).items[0].held);
    assert.equal((await request(next + '/register', c, entry, 409)).code, 'TICKET_UNAVAILABLE');
    await refund(c, entry.ticketId, key(), 409);
    await request(first + '/unregister', c, {});
    assert.equal((await chips(c)).balance, 10000);
    assert.equal((await chips(c)).pending, 0);
    await request(first + '/register', c, entry);
    await request(first + '/cancel', b, {});
    assert.equal((await account(c)).items[0].held, false);
    assert.equal((await chips(c)).balance, 10000);
    await request(next + '/register', c, entry);
    await request(next + '/register', b, {});
    const table = next.replace('tournaments/', 'tables/');
    for (let n = 0; n < 55; n++) {
      const s = await request(table, c);
      if (s.tournament.status === 'completed') break;
      if (s.activePlayerId)
        await request(table + '/action', s.activePlayerId === c.id ? c : b, { action: 'all_in' });
      else await sleep(400);
    }
    const done = await request(next, b);
    assert.equal(done.status, 'completed');
    assert.equal(done.prizePool, 200);
    assert.equal(
      done.finishes.reduce((n, f) => n + f.prize, 0),
      200
    );
    assert(!JSON.stringify(done).includes(entry.ticketId));
    assert.equal((await account(c)).items.length, 0);
    assert.equal((await chips(b)).balance + (await chips(c)).balance, 20100);
    for (const player of [c, b]) assert.equal((await chips(player)).pending, 0);
    const history = (await request('players/me/hands', c)).history;
    const hand = history.find(h => h.tableId === next.split('/')[1]);
    assert(hand);
    const replay = await request('games/' + hand.gameId + '/replay', c);
    assert.equal(
      (await (await import('./verify-hand.mjs')).verifyHand(replay, hand.dealCommitment)).status,
      'verified'
    );
    assert(!/premiumUntil|ticketId|premium-30|entry-100/.test(JSON.stringify({ replay, done })));
    await refund(b, membership.orderId);
    const report = await overview();
    assert(report.reconciled);
    const delta = k => report.flow[k] - baseline[k];
    assert.deepEqual(
      ['granted', 'spent', 'refunded', 'held', 'released', 'used', 'entryChips'].map(delta),
      [750, 450, 300, 3, 2, 1, 100]
    );
    assert.equal(report.daily.length, 30);
    assert(!JSON.stringify(report).includes(a.id));
    console.log(
      'PASS ticket ownership, fee mismatch, double-use rejection, withdrawal, cancellation, premium vs ticket deal verification, full prize, chip conservation and economic reconciliation'
    );
  } finally {
    const paused = await change(policy(live.revision, false));
    assert.equal(paused.enabled, false);
  }
};
