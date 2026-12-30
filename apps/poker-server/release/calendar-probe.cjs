// Called only by the isolated staff test harness. Exercise the actual Cron
// Trigger while the remaining staging suites run. No external mail recipients.
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
module.exports = async function calendarProbe({ origin, register, request, query, cron }) {
  assert(
    ['127.0.0.1', 'primo-poker-server-staging.alabamamike.workers.dev'].includes(origin.hostname)
  );
  const u = await register();
  const call = (path, data) => request(path, u, data);
  const base = 'clubs/' + (await call('clubs', { name: 'Calendar check' })).id + '/';
  const template = await call(base + 'templates', { name: 'Reminder check', buyIn: 100 });
  const start = Date.now() + 14 * 60000;
  const season = await call(base + 'seasons', {
    league: 'Test League',
    name: 'Test season',
    templateId: template.id,
    schedule: {
      firstLocal: new Date(start).toISOString().slice(0, 19),
      timeZone: 'UTC',
      frequency: 'biweekly',
      endsOn: new Date(start + 14 * 86400000).toISOString().slice(0, 10),
    },
  });
  const path = base + 'seasons/' + season.id;
  const [first, second] = season.events;
  assert.equal(first.status, 'registering');
  assert.equal(second.tournamentId, null);
  await call('tournaments/' + first.eventId + '/register', {});
  // This disposable player has no dealt hands. Make their opt-in due now
  // and verify the real scheduler advances once without sending an empty recap.
  const prefs = 'engagement/preferences';
  const saved = await call(prefs, {weeklyGoalDays: null, weeklyRecap: true});
  assert(saved.preferences.nextRecapAt > saved.serverTime);
  await query('UPDATE engagement_preferences SET next_recap=1 WHERE player=?', [u.id]);
  // Dispatch two jobs on the same tick. Simulate a lost acknowledgement
  // for the first and bring the second disposable occurrence forward.
  await query('UPDATE league_events SET due=0 WHERE season=? AND room IN (?,?)', [
    season.id,
    first.eventId,
    second.eventId,
  ]);
  if (cron) {
    await Promise.race([
      cron(),
      sleep(15000, null, { ref: false }).then(() => {
        throw Error('Calendar dispatch stalled');
      }),
    ]);
  }
  return async () => {
    let fired = false;
    try {
      do {
        const { events } = await call(path + '/calendar');
        const { items } = await call('notifications');
        const reminders = items.filter(i => i.ref === first.eventId && i.kind === 'tournament');
        assert(reminders.length <= 1);
        assert(!items.some(i => i.kind === 'activity_recap'));
        const activity = await call('engagement');
        if (activity.preferences.nextRecapAt === activity.currentWeek.endsAt &&
          events[1].tournamentId === second.eventId && reminders.length === 1) {
          fired = true;
          break;
        }
        if (cron) break;
        await sleep(12000);
      } while (Date.now() < start - 60000);
      assert(fired, 'Missing scheduled league game or reminder');
    } finally {
      await call(prefs, {weeklyGoalDays:null,weeklyRecap:false});
      await call(path + '/pause', {});
      for (const event of (await call(path + '/calendar')).events) {
        if (event.status === 'registering')
          await call('tournaments/' + event.tournamentId + '/cancel', {});
      }
      const final = await call(path + '/finalize', {});
      assert.deepEqual(final.standings, []);
      await call(path + '/archive', {});
      await call(base + 'archive', {});
      const wallet = await call('wallet/balance');
      assert.equal(wallet.balance, 10000);
      assert.equal(wallet.pending, 0);
      assert.equal((await call('players/me/progression')).xp,0);
    }
    console.log('PASS scheduled weekly recap advances for an inactive player without sending a notice');
    console.log('PASS scheduled league dispatch, one tournament reminder, cancellation and refund');
  };
};
