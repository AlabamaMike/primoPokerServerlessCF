const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
module.exports = function register(test, LobbyDirectory) {
  test('listing storage ignores late writes and prunes idle tables', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const sql = { exec: (query, ...params) => db.prepare(query).all(...params) };
    const lobby = new LobbyDirectory({ storage: { sql } });
    const send = (method, data) =>
      lobby.fetch(
        new Request('http://internal/tables', {
          method,
          body: JSON.stringify(data),
        })
      );
    const base = {
      id: 'table',
      name: 'Demo',
      lastActivity: Date.now(),
      createdAt: Date.now(),
      gameType: 'texas_holdem',
      smallBlind: 1,
      bigBlind: 2,
      maxPlayers: 6,
      minBuyIn: 20,
      maxBuyIn: 200,
      isActive: true,
      playerCount: 3,
      revision: 3,
    };
    await send('PUT', base);
    await send('PUT', { ...base, revision: 1, playerCount: 1 });
    const read = async () => (await send('POST', { filters: {}, limit: 10 })).json();
    const row = (await read()).tables[0];
    assert.equal(row.seats.occupied, 3);
    assert.equal(row.seats.available, 3);
    db.exec('UPDATE listings SET activity=0');
    assert.equal((await read()).pagination.total, 0);
    await send('PUT', { ...base, lastActivity: 0 });
    assert.equal((await read()).tables.length, 0);
    await send('PUT', { ...base, revision: 4, playerCount: 2 });
    assert.equal((await read()).tables[0].seats.occupied, 2);
  });

  test('lost activity responses never count a hand twice or clear another open table', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const sql = {
      exec(query, ...params) {
        const rows = db.prepare(query).all(...params);
        rows.toArray = () => [...rows];
        return rows;
      },
    };
    const lobby = new LobbyDirectory({ storage: { sql, transactionSync: fn => fn() } });
    const send = (path, data) =>
      lobby.fetch(
        new Request('http://internal/' + path, { method: 'PUT', body: JSON.stringify(data) })
      );
    const hand = {
      hand: 2,
      time: 86400000,
      blind: 2,
      players: [
        { id: 'p', paid: 5, award: 10 },
        { id: 'q', paid: 5, award: 0 },
      ],
    };
    const update = { room: 'one', online: ['p'], results: [hand] };
    await send('activity', update);
    await send('activity', update);
    await send('activity', { room: 'two', online: ['p'], results: [] });
    await send('activity', { room: 'one', online: [], results: [] });
    assert.deepEqual(Array.from(await (await send('presence', {})).json()), ['p']);
    const [row] = await (await send('scores', { start: 1, end: 1, player: 'p' })).json();
    assert.equal(row.handsPlayed, 1);
    assert.equal(row.winnings, 5);
  });

  test('history is participant-only and daily tournament scores survive duplicate publication', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const sql = {exec(query,...params) {
      const rows = db.prepare(query).all(...params);
      rows.toArray = () => [...rows];
      return rows;
    }};
    const lobby = new LobbyDirectory({ storage: { sql, transactionSync: fn => fn() } });
    const send = (path,data={}) => lobby.fetch(new Request('http://internal/'+path,{
      method:'PUT',body:JSON.stringify(data)
    }));
    const time = Date.now();
    const event = {id:'t',status:'completed',entrants:['p','q'],winnerId:'p',prizePool:200,
      createdAt:time,updatedAt:time,finishedAt:time,revision:9};
    const detail = { gameId:'g',format:'tournament',showdown:[{playerId:'p'},{playerId:'q'}],
      actions:[{phase:'pre_flop',playerId:'p',chips:99,raised:true,decisionMs:61}] };
    const hand = {time,hand:1,blind:2,detail,sealed:{p:'first-envelope',q:'second-envelope'},players:[{id:'p',paid:100,award:200},{id:'q',paid:100,award:0}]};
    const update = {room:'t',event,online:[],results:[hand]};
    await send('activity',update);
    await send('activity',update);
    await send('activity',{...update,event:{...event,status:'running',revision:8}});
    const get = async (path,query) => (await send(path,{offset:0,limit:10,...query})).json();
    assert.equal((await get('events',{})).tournaments[0].status,'completed');
    assert.equal((await get('history',{game:'g',player:'z'})).history.length,0);
    assert.equal((await get('history',{player:'p'})).history[0].pot,200);
    const filter = {start:0,end:Math.floor(time/86400000),player:'p'};
    assert.equal((await get('scores',{...filter,gameType:'cash'})).length,0);
    const [row] = await get('scores',filter);
    assert.equal(row.handsPlayed,1);
    assert.equal(row.tournamentsWon,1);
    assert.equal(row.tournamentPrizes,200);
    assert.equal(row.pfr,100);
    assert.equal(row.vpip,100);
    assert.equal(row.showdownWins,1);
    assert.equal((await get('monitor',{})).handsLastHour,1);
    assert.doesNotMatch(JSON.stringify(await get('history',{player:'p'})),/envelope|decisionMs/);
    assert.equal((await send('replay',{player:'z',game:'g'})).status,404);
    const view=await get('replay',{player:'p',game:'g'});
    assert.equal(view.envelope,'first-envelope');
    assert.doesNotMatch(JSON.stringify(view),/second-envelope|decisionMs/);
    db.exec('UPDATE dealt SET played=0');
    assert.equal((await send('replay',{player:'p',game:'g'})).status,404);
    db.exec('DELETE FROM hands');
    assert.equal(db.prepare('SELECT count(*) n FROM private_replay').get().n,0);
  });
  test('progression imports existing results silently, survives restart and ignores replay', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(()=>db.close());
    const sql={exec(q,...args){
      const rows=db.prepare(q).all(...args);
      rows.toArray=()=>[...rows];
      return rows;
    }};
    const state={storage:{sql,transactionSync:fn=>{
      db.exec('BEGIN');
      try{fn();db.exec('COMMIT')}catch(e){db.exec('ROLLBACK');throw e}
    }}};
    const alerts=[];
    class Directory extends LobbyDirectory{
      progressionChanged(rows){alerts.push(...rows)}
    }
    let lobby=new Directory(state);
    const now=Date.now();
    const event={id:'old',status:'completed',entrants:['p'],winnerId:'p',prizePool:100,createdAt:now-2000,updatedAt:now-1000,finishedAt:now-1000,revision:5};
    db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run('old','completed',now-2000,now-1000,5,JSON.stringify(event));
    db.exec(`INSERT INTO scores VALUES('p',1,7,2,0,0,0,0);
      INSERT INTO club_scores VALUES('club','p',2,0,0);
      INSERT INTO finishes VALUES('old','p',1,100);`);
    const read=async()=> (await lobby.fetch(new Request('https://internal/progression',{method:'POST',body:JSON.stringify({player:'p'})}))).json();
    const submit=data=>lobby.fetch(new Request('https://internal/activity',{method:'PUT',body:JSON.stringify({room:'cash',results:[],online:[],...data})}));
    const original=await read();
    assert.equal(original.totals.cashHands,9);
    assert.equal(original.challenges,undefined);
    assert.equal(original.totals.tournamentsWon,1);
    assert.equal(original.earned['first-hand'],null);
    assert.equal(original.earned['tournament-winner'],null);
    assert.equal(alerts.length,0);
    const r={hand:1,time:now,blind:2,players:[{id:'p',paid:2,award:4}]};
    await submit({results:[r]});
    lobby=new Directory(state);
    await submit({results:[r]});
    await submit({room:'old',event:{...event,revision:6}});
    const result=await read();
    assert.equal(result.totals.cashHands,10);
    assert.equal(result.challenges.stars,1);
    assert.deepEqual(Object.keys(result.challenges.earned),['regular']);
    assert.equal(result.challenges.earned.regular,now);
    assert.deepEqual(alerts[0].cosmeticIds,['regular']);
    assert.equal(result.totals.tournamentsPlayed,1);
    assert.equal(result.earned['ten-hands'],now);
    assert.equal(alerts.length,1);
    assert.deepEqual(alerts[0].badges,['ten-hands']);
    assert.equal(alerts[0].xp,165);
    // Simulate a write failure after advancing the hand watermark.
    db.exec("CREATE TRIGGER reject_save BEFORE UPDATE ON scores BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    await assert.rejects(submit({results:[{...r,hand:2}]}),/interrupted/);
    assert.deepEqual(await read(),result);
    db.exec('DROP TRIGGER reject_save');
    await submit({results:[{...r,hand:2}]});
    assert.equal((await read()).totals.cashHands,11);
    assert.equal((await read()).challenges.stars,2);
    assert.equal(alerts.length,2);
    assert.deepEqual(alerts[1].badges,[]);
    assert.deepEqual(alerts[1].cosmeticIds,['ember']);
    assert.equal(alerts[1].challengeCompletions[0].id,'daily-pots');
    await submit({results:[{...r,hand:2}]});
    assert.equal((await read()).challenges.stars,2);
    assert.equal(alerts.length,2);
  });
};
