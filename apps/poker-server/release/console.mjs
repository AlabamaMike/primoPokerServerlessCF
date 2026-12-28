// Standalone Worker. Its sole capability is a private service binding.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const local = env.CONSOLE_ORIGIN === 'test' && url.hostname === '127.0.0.1';
    if ((!local && url.origin !== env.CONSOLE_ORIGIN) || request.headers.has('Upgrade'))
      return new Response(null, { status: 404 });
    if (url.pathname === '/' && request.method === 'GET') return adminConsole();
    if (!url.pathname.startsWith('/api/admin/')) return new Response(null, { status: 404 });
    if (request.method === 'POST') {
      const length = Number(request.headers.get('Content-Length') ?? Infinity);
      if (length > 8192) return new Response(null, { status: 413 });
    }
    return env.STAFF_SERVICE.fetch(request);
  },
};

// This shell contains no staff data. Only the authenticated API provides it.
// Render every external value as text. The session cookie is HTTP-only.
function adminConsole() {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Operations · Primo Poker</title><style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#f2f5f4;color:#14352f;font:15px/1.5 system-ui,sans-serif}
header{background:#103b32;color:#fff}header>div,main{max-width:1180px;margin:auto;padding:20px 5%}
header>div,.row,nav{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header b{font-size:20px;letter-spacing:-.7px;margin-right:auto}header span{font-size:13px;color:#b8ebd9}
em{font-style:normal;color:#8de1be;margin-right:6px}h1,h2{letter-spacing:-.7px;margin:0 0 14px}h1{font-size:26px}h2{font-size:20px}
section,aside{padding:24px;background:white;border-radius:12px;border:1px solid #d5e1de;margin-top:18px}
#login{max-width:440px;margin:10vh auto}label{display:block;margin:16px 0;font-weight:600;font-size:14px}
button,input,select{border:1px solid #becfc9;background:#fff;color:#163c33;font:inherit;border-radius:7px;padding:9px 14px;max-width:100%}
label input{display:block;width:100%;margin-top:6px}button{cursor:pointer;font-weight:600;font-size:14px}
button:hover{border-color:#126c51;background:#ebf8f2}button[aria-pressed=true],.primary{background:#10634e;color:white;border-color:#10634e}
.primary:hover{background:#0e4d3e}button:disabled{opacity:.45;cursor:auto}nav{margin:16px 0 22px}
#search{flex:auto;min-width:12em}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:12px 10px;vertical-align:top;border-bottom:1px solid #e5ece9;overflow-wrap:anywhere;min-width:95px}
th{color:#59716b;font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.5px;background:#f7f9f8}
td small{display:block;color:#59716b}p,small{color:#516d65}#notice{background:#fff1da;color:#774204;padding:10px;border-radius:6px}
#notice:empty,[hidden]{display:none!important}#stamp{margin-left:auto}#pager{margin-top:16px}#detail{overflow-wrap:anywhere}
#detail p{margin:6px 0 14px}#detail h2{margin-top:14px}#detail .row{margin:14px 0}
@media(max-width:650px){section,aside{padding:14px}main{padding:14px 3%}button{padding:9px}nav{gap:6px}td{font-size:13px}}
</style></head><body><header><div><b><em>♠</em> Primo Poker</b><span id="role">Staff operations</span>
<button id="logout" hidden>Sign out</button></div></header>
<main><div role="status" id="notice"></div><section id="login"><h1>Staff sign in</h1><p>Enter the credentials issued for the operations console.</p>
<form id="signin"><label>Staff username<input name="username" autocomplete="username" required></label>
<label>Staff access key<input name="accessKey" type="password" autocomplete="current-password" required></label>
<button class="primary">Sign in</button></form></section>
<div id="workspace" hidden><nav id="nav"></nav>
<section><div class="row"><h1 id="title"></h1><small id="stamp"></small></div>
<form class="row" id="filter"><input aria-label="Search" id="search"><button id="refresh">Refresh</button></form>
<div id="rows"></div><div class="row" id="pager"><button id="prev">Previous</button><button id="next">Next</button></div></section>
<aside id="detail" hidden></aside></div></main>
<script nonce="${nonce}">
'use strict';
const $=id=>document.getElementById(id);
let role='',tab='',offset=0,filter='',seq=0,selection='',pending;
const when=t=>t?new Date(t).toLocaleString():'—';
function node(type,text){const e=document.createElement(type);e.textContent=text;return e}
function button(text,fn){const b=node('button',text);b.type='button';b.onclick=()=>run(fn);return b}
async function run(fn){try{$('notice').textContent='';await fn()}catch(e){$('notice').textContent=e.message;$('notice').scrollIntoView()}}
async function api(path,data){
 const r=await fetch('/api/'+path,{method:data?'POST':'GET',cache:'no-store',headers:{'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined});
 const body=await r.json();
 if(!r.ok){if(role&&r.status===401)reset();
 const failure=Error(body.error?.message||'Request failed');failure.status=r.status;throw failure}
 return body.data
}
function reset(){role=selection='';pending=undefined;seq++;$('workspace').hidden=$('logout').hidden=true;$('login').hidden=false;
 $('role').textContent='Staff operations';for(const key of ['detail','nav','rows'])$(key).replaceChildren();$('search').value=''}
$('logout').onclick=()=>run(async()=>{await api('admin/logout',{});reset()});
$('signin').onsubmit=e=>{e.preventDefault();run(async()=>{
 const form=e.target,credentials=Object.fromEntries(new FormData(form));form.reset();
 await show(await api('admin/login',credentials))
})};
async function show(account){
 reset();role=account.role;
 $('role').textContent=account.username+' / '+role;$('workspace').hidden=$('logout').hidden=false;$('login').hidden=true;
 for(const name of ['Tables','Players','Hands',...(['admin','auditor'].includes(role)?['Audit']:[])])
   $('nav').append(button(name,()=>openTab(name)));
 await openTab('Tables')
}
api('admin/me').then(show).catch(e=>{if(e.status!==401)$('notice').textContent=e.message});
function grid(parent,fields,rows){
 if(!rows.length){parent.append(node('p','No matching records.'));return}
 const wrap=node('div','');wrap.className='scroll';const table=node('table','');const head=table.createTHead().insertRow();
 for(const name of fields)head.append(node('th',name));
 const body=table.createTBody();
 for(const row of rows){const tr=body.insertRow();for(const v of row){const td=tr.insertCell();if(v instanceof Node)td.append(v);else td.textContent=v??'—'}}
 wrap.append(table);parent.append(wrap)
}
function openTab(name){
 tab=name;offset=0;selection=filter='';$('detail').hidden=true;$('search').value='';$('search').hidden=name==='Tables';
 $('search').placeholder=name==='Players'?'Username or player ID':name==='Audit'?'Target ID':'Hand, player or table ID';
 $('title').textContent=name==='Tables'?'Tables and tournaments':name==='Hands'?'Hand history':name==='Audit'?'Audit log':name;
 for(const b of $('nav').children)b.setAttribute('aria-pressed',String(b.textContent===name));
 return refresh()
}
$('filter').onsubmit=e=>{e.preventDefault();filter=$('search').value.trim();offset=0;run(refresh)};
$('prev').onclick=()=>{offset=Math.max(0,offset-20);run(refresh)};
$('next').onclick=()=>{offset+=20;run(refresh)};
let loading=false;
async function refresh(){
 const ticket=++seq;loading=true;
 try{
 const params=new URLSearchParams({limit:'20',offset:String(offset)});
 if(filter)params.set(tab==='Players'?'q':'id',filter);
 const rows=await api('admin/'+tab.toLowerCase()+'?'+params);
 if(ticket!==seq)return;
 const out=$('rows');out.replaceChildren();
 $('prev').disabled=offset===0;$('next').disabled=rows.length<20;
 $('stamp').textContent=(tab==='Tables'?'Live · ':'')+new Date().toLocaleTimeString();
 if(tab==='Tables')grid(out,['Name','Format','Status','Players','Updated'],rows.map(x=>[button(x.name,()=>room(x.id)),x.format,x.status,x.players,when(x.updated)]));
 if(tab==='Players')grid(out,['Player','Player ID','Access','Chat'],rows.map(x=>[button(x.username,()=>person(x.id)),x.id,x.restricted?'Restricted':'Active',x.muted?'Muted':'Open']));
 if(tab==='Hands')grid(out,['Completed','Hand ID','Format','Pot'],rows.map(x=>[button(when(x.completedAt),()=>hand(x)),x.gameId,x.format,x.pot]));
 if(tab==='Audit')grid(out,['Time','Staff','Action','Target','Reason','Outcome'],rows.map(x=>[when(x.created),x.actor,x.action,x.target,x.reason,x.outcome]));
 if(tab==='Tables'&&selection)await room(selection,false)
 }finally{if(ticket===seq)loading=false}
}
setInterval(()=>{if(role&&tab==='Tables'&&!loading&&!document.hidden)run(refresh)},10000);
function panel(title,scroll=true){const d=$('detail');d.hidden=false;d.replaceChildren(node('h2',title));if(scroll)d.scrollIntoView({block:'nearest'});return d}
async function room(id,scroll=true){
 selection=id;const t=await api('admin/tables/'+id);if(selection!==id||tab!=='Tables')return;
 const d=panel(t.name,scroll);d.append(node('p',id+' · Round '+t.handNumber));
 if(t.tournament)d.append(node('p',t.tournament.status+' · '+t.tournament.registered+' entrants · '+t.tournament.prizePool+' chips'));
 for(const b of t.tables){
 d.append(node('h2','Table '+b.tableNumber+' · '+(b.phase||'Waiting')+' · Pot '+b.pot));
 grid(d,['Seat','Player','Chips','Bet','Status'],b.players.map(p=>[p.position+1,p.username,p.chips,p.currentBet,p.id===b.activePlayerId?'Acting':p.status]))}
}
function hand(h){
 const d=panel('Hand '+h.gameId);d.append(node('p','Table '+h.tableId+' · Pot '+h.pot));
 grid(d,['Player','Paid','Award'],h.players.map(p=>[p.id,p.paid,p.award]));
 const cards=cs=>cs.map(c=>c.rank+' '+c.suit).join(' • ');
 d.append(node('p','Board · '+cards(h.communityCards)));
 for(const s of h.showdown)d.append(node('p',s.playerId+' · '+cards(s.cards)));
 if(h.truncated)d.append(node('p','The action list is truncated.'));
 grid(d,['Street','Player','Action','Chips'],h.actions.map(a=>[a.phase,a.playerId,a.action,a.chips]))
}
async function person(id){
 selection=id;const route='admin/players/'+id;
 const p=await api(route);if(selection!==id||tab!=='Players')return;
 const d=panel(p.username);d.append(node('p',id));
 for(const r of p.restrictions)d.append(node('p',r.type+' · '+r.reason+' · '+(r.expiresAt?when(r.expiresAt):'Permanent')));
 const options=[];
 if(['moderator','admin'].includes(role))options.push('mute','unmute','suspend','unsuspend');
 if(role==='admin')options.push('ban','unban');
 if(['finance','admin'].includes(role))options.push('adjust','refund');
 if(options.length){
 const f=node('form','');f.className='row';const op=node('select','');op.setAttribute('aria-label','Operation');
 for(const action of options)op.add(new Option(action,action));
 const value=node('input',''),reason=node('input',''),submit=node('button','Review change');
 reason.placeholder='Reason or case number';reason.required=true;reason.minLength=3;reason.maxLength=500;
 const field=()=>({'mute':'durationSeconds','suspend':'durationSeconds','refund':'transactionId','adjust':'amount'})[op.value];
 op.onchange=()=>{value.value='';value.hidden=!field();value.required=!value.hidden;value.type=field()==='transactionId'?'text':'number';
 value.placeholder=field()==='transactionId'?'Withdrawal ID':field()==='amount'?'Signed chip amount':'Duration in seconds'};op.onchange();
 f.append(op,value,reason,submit);d.append(f);
 f.onsubmit=e=>{e.preventDefault();run(async()=>{
 const action=op.value,body={reason:reason.value.trim()};if(field())body[field()]=value.type==='number'?Number(value.value):value.value;
 const signature=JSON.stringify([id,action,body]);
 if(!confirm('Apply '+action+' '+value.value+' to '+p.username+' ('+id+')? '+body.reason))return;
 if(['adjust','refund'].includes(action)){
 if(pending&&pending.signature!==signature)throw Error('Resolve the prior wallet request before making a different change.');
 pending=pending||{signature,key:crypto.randomUUID()};body.idempotencyKey=pending.key}
 submit.disabled=true;
 try{await api(route+'/'+action,body);if(body.idempotencyKey)pending=undefined;await person(id);await refresh();$('notice').textContent='Change recorded.'}
 catch(err){if(body.idempotencyKey&&[400,404,409].includes(err.status))pending=undefined;throw err}
 finally{submit.disabled=false}
 })};
 }
 if(['admin','finance','auditor'].includes(role)){
 const wallet=button('Review wallet',async()=>{
 const w=await api(route+'/wallet');wallet.remove();d.append(node('p','Balance '+w.balance+' · Held '+w.frozen+' · Available '+w.available));
 grid(d,['Time','Type','Amount','Transaction ID'],w.transactions.map(t=>[when(t.timestamp),t.type,t.amount,t.id]))});
 d.append(wallet)}
}
</script></body></html>`;
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
