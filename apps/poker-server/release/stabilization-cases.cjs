const assert = require('node:assert/strict');
const WebSocket = require('ws');
const {setTimeout:sleep} = require('node:timers/promises');

// Called only from the local and staging acceptance runner.
module.exports = async function stabilization({host,agent,api,extraUser}){
  const origin=new URL(host);
  assert(['127.0.0.1','primo-poker-server-staging.alabamamike.workers.dev'].includes(origin.hostname));
  const [owner,guest,peer,reader]=await Promise.all(Array.from({length:4},extraUser));
  const config={name:'Compatibility test',gameType:'texas_holdem',bettingStructure:'no_limit',
    gameFormat:'cash',maxPlayers:2,minBuyIn:20,maxBuyIn:200,smallBlind:1,bigBlind:2};
  const event={name:'Public registration',maxPlayers:2,buyIn:20};
  for(const [path,body] of [['tables',config],['tournaments',event]]){
    const err=await api(path,owner.token,{...body,clubId:'bad'},400);
    assert.equal(err.code,'INVALID_CLUB_INPUT');
    assert.equal(err.field,'clubId');
    assert.equal((await api(path,owner.token,{...body,clubId:crypto.randomUUID()},403)).code,'CLUB_FORBIDDEN');
  }
  const tournament='tournaments/'+(await api('tournaments',owner.token,event)).id;
  assert.equal((await api(tournament+'/cancel',guest.token,{},403)).code,'TOURNAMENT_FORBIDDEN');
  await api(tournament+'/cancel',owner.token,{});
  for(const id of [peer.id,crypto.randomUUID()]){
    for(const suffix of ['','/achievements'])
      assert.equal((await api('profiles/'+id+suffix,guest.token,null,404)).code,'PROFILE_NOT_FOUND');
  }
  for(const body of [Array(4097).fill(0),Array.from({length:65}).reduce(x=>[x],0)])
    assert.equal((await api('tables',owner.token,body,413)).code,'PAYLOAD_TOO_LARGE');
  for(const route of ['friends','friends/requests/sent','blocks']){
    for(const query of ['limit=abc','limit=0','limit=101','offset=-1','limit=1&limit=1','offset=1.5'])
      assert.equal((await api(route+'?'+query,owner.token,null,400)).code,'INVALID_PAGINATION');
  }
  for(const u of [guest,peer]){
    const {id}=await api('friends/request',owner.token,{receiverId:u.id},201);
    await api('friends/'+id+'/accept',u.token,{});
  }
  for(const route of ['friends','blocks']){
    if(route==='blocks')for(const u of [guest,peer])await api('blocks',owner.token,{playerId:u.id});
    const all=(await api(route,owner.token))[route];
    assert.equal(all.length,2);
    for(const offset of [0,1,2])
      assert.deepEqual((await api(route+'?limit=1&offset='+offset,owner.token))[route],all.slice(offset,offset+1));
  }
  console.log('PASS stable friend and block paging, typed errors for private profiles, club IDs, oversized bodies and tournament permissions');

  const advanced='players/me/statistics/advanced';
  for(const [query,field] of [['foo=1','foo'],['days=2&days=3','days'],['days=0','days'],
    ['format=xyz','format'],['startDate=bad','startDate'],['playerId=other','playerId']]){
    const err=await api(advanced+'?'+query,reader.token,null,400);
    assert.equal(err.code,'INVALID_STATISTICS_QUERY');
    assert.equal(err.field,field);
  }
  for(let i=0;i<24;i++)await api(i%2?advanced:'players/me/statistics',reader.token);
  await Promise.all(Array.from({length:6},async(_,i)=>{
    const err=await api(i%2?advanced:'players/me/statistics',reader.token,null,429);
    assert.equal(err.code,'RATE_LIMIT_EXCEEDED');
    assert(err.retryAfter>0&&err.retryAfter<=60);
  }));
  await api(advanced,guest.token);
  assert.equal((await api('games/'+crypto.randomUUID()+'/replay',reader.token,null,404)).code,'HAND_NOT_FOUND');
  console.log('PASS shared statistics budget includes rejected queries, six concurrent 429s, independent player and replay budgets');

  const username='socket'+crypto.randomUUID().slice(0,8),password=crypto.randomUUID()+'Aa1!';
  const user=await api('auth/register',null,{username,password,email:username+'@example.invalid'});
  const current=(await api('auth/login',null,{username,password})).tokens.accessToken;
  const table=(await api('tables',owner.token,config)).tableId;
  const sockets=[];
  const listen=(token,room)=>{
    const ws=new WebSocket(origin.origin.replace(/^http/,'ws')+(room?'/?tableId='+room+'&token='+token:'/api/notifications/socket'),
      room?[]:['primo.notifications.v1',token],{agent,handshakeTimeout:10000});
    const state={frames:[],ws};
    sockets.push(state);
    ws.on('message',raw=>state.frames.push({...JSON.parse(raw),at:Date.now()}));
    ws.on('close',code=>{state.closed=code});
    ws.on('error',()=>{state.failed=true});
    return state;
  };
  const wait=async(check,label,ms=10000)=>{
    for(let i=0;i<ms/50;i++){
      if(check())return;
      await sleep(50);
    }
    throw Error('Missing '+label);
  };
  const revoked=s=>s.frames.find(m=>m.type==='error'&&m.payload.code==='SESSION_REVOKED');
  try{
    const old=[listen(user.tokens.accessToken,table),listen(user.tokens.accessToken)],keep=listen(current);
    await wait(()=>old[0].frames.some(m=>m.type==='table_state_update')&&[old[1],keep].every(s=>s.frames.some(m=>m.type==='notification_sync')),'socket snapshots');
    const start=Date.now();
    await api('account/revoke',current,{sessionId:'others'});
    await wait(()=>old.every(revoked),'revocation frames',3000);
    assert(!revoked(keep));
    await api('players/me',current);
    await api('players/me',user.tokens.accessToken,null,401);
    const all=Date.now();
    await api('account/revoke',current,{sessionId:'all'});
    await wait(()=>revoked(keep),'idle notification revocation',3000);
    const elapsed=[...old.map(s=>revoked(s).at-start),revoked(keep).at-all];
    assert(elapsed.every(ms=>ms<3000));
    await wait(()=>sockets.every(s=>s.closed===4003),'4003 close after frames',36000);
    for(const s of sockets)assert.equal(s.frames.at(-1).payload.code,'SESSION_REVOKED');
    console.log('PASS inactive notification and table sessions received targeted revocation before 4003, frame latencies ms',elapsed);
  }finally{
    for(const {ws} of sockets)if(ws.readyState!==3)ws.terminate();
  }
};
