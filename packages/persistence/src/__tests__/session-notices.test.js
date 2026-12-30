const {state,socket}=require('./worker-fixtures');
const {GameTableDurableObject}=require('../game-table-do');
const {disconnectSessions}=require('../session-notices');

test('revocation does not disconnect the same player on a retained session or other players',async()=>{
  const ctx=state();
  const table=new GameTableDurableObject(ctx,{});
  const attach=(playerId,sessionId)=>{
    const ws=socket();
    ws.serializeAttachment({playerId,sessionId});
    ctx.acceptWebSocket(ws);
    return ws;
  };
  const revoked=attach('p','old'),kept=attach('p','new'),other=attach('q','old');
  const closed=attach('p','old');
  closed.readyState=3;
  const request=new Request('https://internal/staff/sessions',{method:'POST',
    body:JSON.stringify({player:'p',sessions:['old']})});
  expect((await table.fetch(request)).status).toBe(204);
  expect(revoked.messages).toMatchObject([{type:'error',payload:{code:'SESSION_REVOKED'}}]);
  expect(revoked.close).toHaveBeenCalledWith(4003,'Session revoked');
  expect(revoked.send.mock.invocationCallOrder[0]).toBeLessThan(revoked.close.mock.invocationCallOrder[0]);
  for(const s of [kept,other,closed])expect(s.close).not.toHaveBeenCalled();
});

test('empty revocations do no work and failures cannot undo session deletion',async()=>{
  const fetch=jest.fn().mockResolvedValueOnce(new Response(null,{status:204}))
    .mockResolvedValueOnce(new Response(null,{status:503})).mockRejectedValueOnce(Error('offline'));
  const ns={idFromName:String,get:()=>({fetch})};
  const warning=jest.spyOn(console,'warn').mockImplementation(()=>{});
  try{
    await disconnectSessions(ns,'p',[]);
    await disconnectSessions(undefined,'p',['a']);
    expect(fetch).not.toHaveBeenCalled();
    for(const id of ['old','a','b'])await disconnectSessions(ns,'p',[id]);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({player:'p',sessions:['old']});
    expect(warning).toHaveBeenCalledTimes(2);
  }finally{warning.mockRestore()}
});
