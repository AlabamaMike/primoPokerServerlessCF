const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
module.exports = async function leagues({ origin, request, staff, roles, register, query, cron }) {
  const [owner, guest, other] = await Promise.all([register(), register(), register()]);
  const club = await request('clubs', owner, { name: 'League staging' });
  const path = 'clubs/' + club.id;
  const get = (suffix, u = owner, status = 200) => request(path + '/' + suffix, u, null, status);
  const post = (suffix, data = {}, status = 200, u = owner) =>
    request(path + '/' + suffix, u, data, status);
  await post('invite', { playerId: guest.id });
  await post('accept', {}, 200, guest);
  const settings = {
    name: 'Weekly Holdem',
    maxPlayers: 2,
    buyIn: 20,
    bigBlind: 20,
    handsPerLevel: 1,
  };
  await get('seasons', other, 404);
  await post('templates', settings, 403, guest);
  await post('templates', { ...settings, prizePercentages: [25, 75] }, 400);
  const template = await post('templates', settings);
  await post('templates', settings, 409);
  assert.equal((await get('templates', guest)).templates[0].id, template.id);
  const local = origin.hostname === '127.0.0.1';
  const now = Date.now(),
    start = now + (local ? 9000 : 35000);
  const season = {
    league: 'Friday Poker',
    name: 'Season 1',
    templateId: template.id,
    scoring: { byPlace: [12, 3], participation: 2, perOpponentBeaten: 1 },
    schedule: {
      frequency: 'weekly',
      timeZone: 'UTC',
      firstLocal: new Date(start).toISOString().slice(0, 19),
      endsOn: new Date(start + 14 * 86400000).toISOString().slice(0, 10),
    },
  };
  await post(
    'seasons',
    { ...season, schedule: { ...season.schedule, timeZone: 'Nowhere/Town' } },
    400
  );
  const created = await post('seasons', season);
  const route = 'seasons/' + created.id;
  const [first, next] = created.events;
  assert.equal(created.events.length, 3);
  assert.equal(first.status, 'registering');
  assert.equal(next.status, 'scheduled');
  const id = first.tournamentId,
    tour = 'tournaments/' + id;
  const users = [owner, guest];
  for (const u of users) await request(tour + '/register', u, {});
  if (cron) {
    await cron();
    await cron();
    const inbox = (await request('notifications', guest)).items;
    assert.equal(inbox.filter(i => i.kind === 'tournament' && i.ref === id).length, 1);
  }
  assert.equal((await request(tour, guest)).seasonId, created.id);
  await request(tour, other, null, 404);
  const conflict=async (path,body,reason)=>{
    const err=await post(path,body,409);
    assert.equal(err.code,'SEASON_CONFLICT');
    assert.equal(err.reason,reason);
  };
  await conflict('seasons',{...season,name:'Overlapping'},'OVERLAP');
  await conflict(route+'/finalize',{},'OPEN_GAMES');
  await post(route + '/pause', {}, 403, guest);
  await post(route + '/pause');
  assert.equal((await get(route + '/calendar', guest)).events[1].status, 'paused');
  await conflict(route+'/sync',{},'INVALID_TRANSITION');
  await post(route + '/resume');
  // Replay a lost acknowledgement, racing two dispatchers on the same D1 row.
  await query('UPDATE league_events SET due=0 WHERE room=? AND season=?', [id, created.id]);
  await Promise.all([post(route + '/sync'), post(route + '/sync')]);
  assert.equal((await get('lobby', guest)).tournaments.filter(t => t.id === id).length, 1);
  assert.equal((await get(route, guest)).events[0].usage, undefined);
  const until = start + 48000;
  await sleep(Math.max(0, start - Date.now() + 200));
  let result;
  while (Date.now() < until) {
    const state = await request('tables/' + id, owner);
    if (state.tournament.status === 'completed') {
      result = state.tournament;
      break;
    }
    if (state.activePlayerId)
      await request(
        'tables/' + id + '/action',
        users.find(u => u.id === state.activePlayerId),
        { action: 'all_in' }
      );
    else await sleep(500);
  }
  assert(result?.winnerId);
  const final = await post(route + '/finalize');
  assert.equal(final.champion.playerId, result.winnerId);
  assert.equal(final.champion.points, 15);
  assert.equal(final.standings[1].points, 5);
  assert.equal(final.events[1].status, 'cancelled');
  assert.equal(final.events[0].results.length, 2);
  assert(final.standings.every(s => s.username));
  const wallets = await Promise.all(users.map(u => request('wallet/balance', u)));
  assert.equal(wallets[0].balance + wallets[1].balance, 20000);
  assert(wallets.every(w => w.pending === 0));
  await post(route + '/archive');
  await post(route + '/resume', {}, 409);
  assert.deepEqual((await get(route + '/standings', guest)).standings, final.standings);
  for (const u of users) {
    const won = u.id === final.champion.playerId;
    const progress = await request('players/me/progression', u);
    const board=await request('players/me/challenges',u);
    assert.equal(board.stars,won?2:1);
    assert.deepEqual(board.inventory.map(c=>c.id),won?['contender','crown']:['contender']);
    assert.equal(board.objectives.find(o=>o.id==='season-events').current,1);
    assert.equal(board.objectives.find(o=>o.id==='weekly-event').remaining,0);
    assert.equal(board.objectives.find(o=>o.id==='daily-deal').current,0);
    assert.equal(progress.totals.leagueEvents, 1);
    assert.equal(progress.totals.cashHands, 0);
    assert.equal(progress.totals.tournamentsPlayed, 1);
    assert.equal(progress.totals.seasonTitles, Number(won));
    assert.equal(progress.level, won ? 2 : 1);
    assert.equal(progress.xp, won ? 100 : 30);
    const title = progress.achievements.find(m => m.id === 'season-champion');
    assert.equal(title.unlocked, won);
    assert.equal(title.unlockedAt, won ? final.finalized : null);
    const inbox = (await request('notifications', u)).items.filter(i => i.kind === 'progression');
    assert.equal(
      inbox.filter(i => i.detail.badges.includes('season-champion')).length,
      Number(won)
    );
    assert.equal(inbox.filter(i => i.detail.levelUp).length, Number(won));
  }
  console.log('PASS weekly tournament and seasonal payout cosmetics, no cash credit or cancelled event credit');
  console.log('PASS completed tournament XP, level-up and season champion after archive');
  const usage = (await staff(path, roles.admin)).usage;
  const review = usage.seasons[0];
  assert.equal(usage.leagues[0].sampledObjectUsd, review.sampledObjectUsd);
  assert.equal(review.participants, 2);
  assert.equal(review.completed, 1);
  assert.equal(review.failures, 0);
  assert(review.sampledObjectUsd > 0 && review.events[0].attempts >= 2);
  assert.equal((await get('seasons', guest)).seasons[0].status, 'archived');
  // Exercise the manager role independently of the owner's mutation budget.
  await post('role',{playerId:guest.id,role:'manager'});
  const manage=(path,body={},status=200)=>post(path,body,status,guest);
  const managerConflict=async(body,reason)=>{
    const err=await manage('seasons',body,409);
    assert.equal(err.code,'SEASON_CONFLICT');
    assert.equal(err.reason,reason);
  };
  // Use dates beyond automatic provisioning to check name and calendar locks.
  const future=n=>new Date(Date.now()+n*86400000).toISOString();
  const planned={...season,league:'Autumn',name:'Early end',schedule:{
    ...season.schedule, firstLocal:future(45).slice(0,19), endsOn:future(68).slice(0,10)}};
  for(const [field,value] of [['firstLocal','2020-01-01T10:00'],['endsOn',future(400+45).slice(0,10)],
    ['timeZone','Invalid/Zone']]){
    const err=await manage('seasons',{...planned,schedule:{...planned.schedule,[field]:value}},400);
    assert.equal(err.field,'schedule.'+field);
  }
  await managerConflict({...planned,templateId:crypto.randomUUID()},'TEMPLATE_MISSING');
  const early=await manage('seasons',planned);
  await manage('seasons/'+early.id+'/pause');
  await managerConflict({...planned,name:'New'},'OVERLAP');
  await manage('seasons/'+early.id+'/finalize');
  await managerConflict(planned,'NAME_TAKEN');
  const replacement=await manage('seasons',{...planned,name:'New'});
  await manage('seasons/'+replacement.id+'/finalize');
  for(const s of [early,replacement])await manage('seasons/'+s.id+'/archive');
  const last=await manage('seasons',{...planned,name:'Restart'});
  await manage('seasons/'+last.id+'/finalize');
  assert.equal((await get('seasons/'+early.id)).status,'archived');
  const capacityClub='clubs/'+(await request('clubs',other,{name:'Calendar limits'})).id+'/';
  const capacity=(suffix,body,status=200)=>request(capacityClub+suffix,other,body,status);
  const limitTemplate=await capacity('templates',settings);
  const scheduled=[];
  for(let i=0;i<12;i++)scheduled.push(await capacity('seasons',{...planned,league:'Calendar '+i,templateId:limitTemplate.id}));
  assert.equal((await capacity('seasons',{...planned,templateId:limitTemplate.id},409)).reason,'SEASON_LIMIT');
  for(const row of scheduled)await capacity('seasons/'+row.id+'/finalize',{});
  await capacity('archive',{});
  console.log('PASS league conflict reasons, date fields and reuse after finalization and archive');
  // Reuse a template across seasons. The next January 31 is always within a year.
  const today = new Date();
  const year = today.getUTCFullYear() + (today.getUTCMonth() === 0 ? 0 : 1);
  const winter = await post('seasons', {
    ...season,
    league: 'Winter',
    name: 'Monthly',
    schedule: {
      frequency: 'monthly',
      timeZone: 'America/New_York',
      firstLocal: year + '-01-31T19:00',
      endsOn: year + '-03-31',
    },
  });
  assert.equal(winter.events.length, 3);
  assert.equal(new Date(winter.events[0].startsAt).getUTCHours(), 0);
  assert.equal(new Date(winter.events[2].startsAt).toISOString(), year + '-03-31T23:00:00.000Z');
  if (winter.events[0].tournamentId)
    await request('tournaments/' + winter.events[0].tournamentId + '/cancel', owner, {});
  await post('seasons/' + winter.id + '/finalize');
  await post('archive');
  console.log(
    'PASS league calendar, scheduling replay, club isolation, scoring, archive, cost attribution and wallet conservation'
  );
};
