const assert = require('node:assert/strict');

// Both Worker isolates use the same D1 database and the same directory object.
module.exports = async function checkBudget(mf) {
  const hosts=[await mf.ready,await mf.unsafeGetDirectURL('replica')];
  assert(hosts.every(h=>h.hostname==='127.0.0.1'));
  const username='budget'+crypto.randomUUID().slice(0,8);
  const result=await fetch(new URL('/api/auth/register',hosts[0]),{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({username,email:username+'@example.invalid',password:crypto.randomUUID()+'Aa1!'})
  });
  assert.equal(result.status,200);
  const {accessToken}=(await result.json()).data.tokens;
  const read=async i=>{
    const res=await fetch(new URL('/api/players/me/statistics/advanced',hosts[i%2]),{
      headers:{Authorization:'Bearer '+accessToken}
    });
    const body=await res.json();
    if(res.status===429){
      assert.equal(body.error.code,'RATE_LIMIT_EXCEEDED');
      assert.equal(Number(res.headers.get('Retry-After')),body.error.retryAfter);
    }
    return res.status;
  };
  const statuses=await Promise.all(Array.from({length:36},(_,i)=>read(i)));
  assert.equal(statuses.filter(s=>s===200).length,30);
  assert.equal(statuses.filter(s=>s===429).length,6);
  assert.deepEqual(await Promise.all([read(0),read(1)]),[429,429]);
  console.log('PASS two Worker isolates share one 30-request statistics budget');
};
