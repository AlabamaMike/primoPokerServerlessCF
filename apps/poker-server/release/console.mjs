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
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:10px;margin:20px 0}
.cards>div{padding:16px;background:#eff6f4;border-radius:9px}.cards strong{display:block;font-size:23px;letter-spacing:-.6px;overflow-wrap:anywhere}
.alert{color:#864600;background:#fff3da;padding:14px;border-radius:8px}#rows .row{margin:24px 0 8px}#rows h2{margin:0 auto 0 0}textarea{display:block;width:100%}summary{cursor:pointer;font-weight:600}nav{flex-wrap:wrap;display:flex;gap:5px}
@media(max-width:650px){section,aside{padding:14px}main{padding:14px 3%}button{padding:9px}nav{gap:6px}td{font-size:13px}}
</style></head><body><header><div><b><em>♠</em> Primo Poker</b><span id="role">Staff operations</span>
<button id="logout" hidden>Sign out</button></div></header>
<main><div role="status" id="notice"></div><section id="login"><h1>Staff sign in</h1><p>Enter the credentials issued for the operations console.</p>
<form id="signin" method="post"><label>Staff username<input name="username" autocomplete="username" required></label>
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
 for(const name of ['Tables','Players','Hands',...(['admin','auditor'].includes(role)?['Audit']:[]),...(role==='admin'?['Operations','Costs']:[])])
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
let month=new Date().toISOString().slice(0,7);
const money=n=>n==null?'—':'$'+Number(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:6});
const count=n=>n==null?'—':Number(n).toLocaleString('en-US',{maximumFractionDigits:4});
function cards(out,values){
 const row=node('div','');row.className='cards';
 for(const [label,value] of Object.entries(values)){
   const box=node('div','');box.append(node('small',label),node('strong',value??'—'));row.append(box)
 }
 out.append(row)
}
function download(name,rows){
 const csv=rows.map(row=>row.map(v=>'"'+String(v??'').replaceAll('"','""')+'"').join(',')).join(String.fromCharCode(13,10));
 const url=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));
 const a=node('a','');a.href=url;a.download=name+'-'+month+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),5000)
}
function reportTable(out,name,fields,rows){
 const title=node('div','');title.className='row';
 title.append(node('h2',name),button('CSV',()=>download(name,[fields,...rows])));out.append(title);
 grid(out,fields,rows);
}
function settings(out,policy){
 const box=node('details','');box.append(node('summary','Budget, invoice and rate settings'));
 box.append(node('p','USD per million units or per GB-month. Overrides use [included units, price]. Rates and alert thresholds carry forward from the selected UTC month. Invoices apply only to that month.'));
 const form=node('form','');
 for(const [key,title] of Object.entries({budget:'Monthly budget USD',fee:'Assigned fixed fee USD',invoice:'Closed month invoice share USD',spike:'Volume spike multiplier',silenceHours:'Silence threshold in hours'})){
   const l=node('label',title),input=node('input','');input.type='number';input.name=key;input.step='any';input.min='0';input.value=policy[key]??'';input.placeholder='Unset';l.append(input);form.append(l)
 }
 const channels=node('fieldset','');channels.append(node('legend','Notify via the hourly GitHub health workflow'));
 for(const key of ['service','games','wallet','budget','telemetry','recovery']){
   const label=node('label',''),check=node('input','');check.type='checkbox';check.value=key;
   check.style.display='inline';check.checked=!policy.notifications||policy.notifications.includes(key);
   label.append(check,' '+key);channels.append(label)
 }
 form.append(channels,node('small','The dashboard always shows all warnings. Health probe failures and missing snapshots always trigger the workflow.'));
 const rates=node('textarea','');rates.name='overrides';rates.value=JSON.stringify(policy.overrides,null,2);rates.rows=5;
 const label=node('label','Rate overrides (JSON)');label.append(rates);form.append(label,node('button','Save settings'));
 form.onsubmit=e=>{e.preventDefault();const data=Object.fromEntries(new FormData(form));run(async()=>{
   for(const key of Object.keys(data))data[key]=key==='overrides'?JSON.parse(data[key]):data[key]===''?null:Number(data[key]);
   await api('admin/operations/policy',{...data,month:policy.month,notifications:[...channels.querySelectorAll('input:checked')].map(x=>x.value)});await refresh();$('notice').textContent='Settings saved.'
 })};
 box.append(form);out.append(box)
}
function accountBilling(out,billing){
 out.append(node('h2','Cloudflare account invoices'));
 if(!billing?.collected){out.append(node('p','Waiting for the first billing sync.'));return}
 out.append(node('p','All services on this account, grouped by invoice date in UTC. Service periods can differ. Last billing sync '+when(billing.collected)+'.'));
 if(!billing.summary){out.append(node('p','This month falls outside the 13-month billing history.'));return}
 const {lines,excluded}=billing.summary;
 if(excluded)out.append(node('p',excluded+' other billing records excluded from invoice totals.'));
 if(!lines.length){out.append(node('p','No issued invoices found for this month.'));return}
 const format=(n,d)=>(n/10**d).toFixed(d);
 for(const currency of new Set(lines.map(x=>x.currency))){
   const group=lines.filter(x=>x.currency===currency);
   const total=k=>group.reduce((sum,x)=>sum+x[k],0);
   const amount=k=>currency+' '+format(total(k),group[0].decimals);
   cards(out,{'Invoiced':amount('amount'),'Remaining per Cloudflare':amount('remaining'),'Invoices':total('count')})
 }
 reportTable(out,'Invoice breakdown',['UTC month','Currency','Status','Invoices','Invoiced','Remaining'],
   lines.map(x=>[month,x.currency,x.status,x.count,format(x.amount,x.decimals),format(x.remaining,x.decimals)]))
}
function operations(out,r){
 const {live:l,platform,finance:f,costs:c}=r,rooms=platform?.rooms;
 const bar=node('div','');bar.className='row';const date=node('input','');date.type='month';date.value=month;date.max=new Date().toISOString().slice(0,7);date.setAttribute('aria-label','Report month');
 date.onchange=()=>{if(date.value){month=date.value;run(refresh)}};
 bar.append(date,node('small',r.environment+' · '+r.version+' · UTC · live counters at last refresh'));out.append(bar);
 if(r.alerts.length){const msg=node('p',r.alerts.join(' · '));msg.className='alert';out.append(msg)}
 if(tab==='Operations'){
   cards(out,{'Online players':l?.onlinePlayers,'Active seats':rooms?.activeSeats,'Sockets':rooms?.sockets,'Spectators':rooms?.spectators,'Running tables':rooms?.runningTables,'Waiting rooms':rooms?.waitingRooms,'Tournaments':l?.runningTournaments,'Hands last hour':l?.handsLastHour});
   out.append(node('h2','Recovery and incident history'),node('p','Latest Cloudflare recovery checks. Separate restore points require reconciliation before resuming play.'));
   cards(out,{'D1 integrity and bookmark':when(r.recovery?.checked),'Wallet and directory bookmarks':when(r.recovery?.objectsChecked)});
   out.append(button('Check object backups',()=>run(async()=>{await api('admin/operations/checkpoint',{});await refresh()})));
   reportTable(out,'Incident history',['UTC','Build','Alerts'],r.trend.filter(x=>x.alerts.length).map(x=>[new Date(x.created).toISOString().slice(0,16),x.release,x.alerts.join(' · ')]));
   reportTable(out,'Hourly capacity',['UTC','Online','Sockets','Active seats','Tables','Events'],r.trend.map(x=>[new Date(x.created).toISOString().slice(0,16),x.online,x.sockets,x.seats,x.tables,x.tournaments]));
   out.append(node('h2','Play chips'),node('p','Latest wallet ledger rows compared with current balances and holds. Unverified wallets predate full ledger detail.'));
   if(f){
     cards(out,{'Gross':count(f.gross),'Available':count(f.available),'Held':count(f.held),'Open holds':f.holds,'Ledger differences':f.discrepancies,'Invalid balances':f.invalid,'Unverified':f.unverified,'Pending over 5 min':r.pending});
     const fields=['issuance','deposit','withdrawal','buy_in','cash_out','adjustment','refund','received','sent'];
     reportTable(out,'Daily chip flows',['UTC day',...fields],Object.entries(f.flows).filter(([day])=>day.startsWith(month)).sort().reverse().map(([day,v])=>[day,...fields.map(k=>v[k]??0)]))
   }
   reportTable(out,'Hourly health',['UTC','Build','Online','Tables','Hands','Events','Gross','Held','Alerts'],r.trend.map(t=>[new Date(t.created).toISOString().slice(0,16),t.release,t.online,t.tables,t.hands,t.tournaments,t.gross,t.held,t.alerts.join(' · ')]));
 }else{
   accountBilling(out,c.billing);
   out.append(node('hr',''));
   out.append(node('h2','Poker hosting estimates'),node('p','Invoice share and variance use the amount you assign to poker for a closed month. Account invoices include other services.'));
   cards(out,{'Allocated estimate':money(c.base.allocated),'Marginal usage':money(c.base.marginal),'Monthly forecast':money(c.forecast),'Budget':money(c.policy.budget),'Fixed share':money(c.base.fee),'Invoice share':money(c.policy.invoice),'Estimate minus invoice':money(c.invoiceVariance),'Observed days':c.observedDays});
   out.append(node('p','Partial USD estimates · '+(c.policy.overrides&&Object.keys(c.policy.overrides).length?'Custom overrides applied':'Standard paid assumptions')+'. Last provider sync '+when(c.lastProvider)+'. Baseline '+c.activityDays+' active days'+(c.hasTournamentWindow?'':' · no completed tournament window')+'.'),
    node('p','Unmeasured · '+(c.unmeasured.join(', ')||'none')+'. Sampled traces fill request and CPU gaps. Unavailable shared usage assumes zero competing demand.'));
   settings(out,c.policy);
   reportTable(out,'Largest variable costs',['Resource','Allocated USD','Marginal USD'],(c.topCosts||[]).map(x=>[x.metric,x.allocation,x.cost]));
   if(!c.topCosts?.length)out.append(node('p','No measured variable overages for this period.'));
   reportTable(out,'Highest CPU usage',['Workload','Estimated CPU ms'],c.topCpu||[]);
   out.append(node('p','Active players are distinct participants dealt into a hand this month. Per-player costs are unavailable outside the activity window.'));
   reportTable(out,'Resource costs',['Meter','Poker units','Other usage','Included','Rate','Marginal USD','Allocated USD'],c.base.lines.map(x=>[x.metric,x.units,x.other,x.included,x.rate,x.cost,x.allocation]));
   out.append(node('p','Blended ratios use all measured hosting costs. Active time counts dealt seats and tables during completed hands. Projections assume linear traffic, constant storage and unchanged other workloads. Low confidence until representative traffic is measured.'));
   reportTable(out,'Unit economics',['Unit','Quantity','Marginal USD','Allocated USD'],c.units.map(x=>[x.unit,x.quantity,x.marginal,x.allocated]));
   reportTable(out,'Concurrency scenarios',['Players','Monthly USD','First allowance'],c.scenarios.map(x=>[x.players,x.usd,x.firstLimit]));
   reportTable(out,'Tournament fields',['UTC day','Field size','Completed','Entrants'],c.events.map(x=>[new Date(x.day*86400000).toISOString().slice(0,10),x.field,x.tournaments,x.entries]));
 }
 reportTable(out,'Release comparison',['Build','Samples','Est. calls','CPU ms per 1,000','Mean wall ms','Over 500 ms','Errors'],(c.releases||[]).map(x=>[x.release,x.samples,x.calls,count(x.cpuPerThousand),count(x.meanWall),x.slow,x.errors]));
 reportTable(out,'Workload profile',['Workload','Build','Samples','Est. calls','CPU ms','Average wall ms','Peak ms','Over 500 ms','Errors','Rollup writes'],c.workloads.map(w=>[w.workload,w.release,w.samples,w.calls,w.cpu,Math.round(w.elapsed/w.calls),w.peak,w.slow,w.errors,w.updates]));
 reportTable(out,'D1 operations',['UTC day','Operation','Queries','Rows read','Rows written','Time ms'],c.queries.map(q=>[q.day,q.name,q.count,q.rowsRead,q.rowsWritten,q.queryDurationMs]));
 reportTable(out,'Weekly totals',['From Monday','Requests','Hands','Events','Errors'],c.weeks.map(w=>[w.week,w.calls,w.hands,w.tournaments,w.errors]));
 reportTable(out,'Daily usage',['UTC day','Source','Requests','Sample estimate','CPU ms','Errors','Hands','Events'],c.daily.map(d=>[d.day,d.source,d.requests,d.estimatedCalls,d.cpuMs,d.errors,d.hands,d.tournaments]))
}

function openTab(name){
 $('search').disabled=$('pager').hidden=['Operations','Costs'].includes(name);
 tab=name;offset=0;selection=filter='';$('detail').hidden=true;$('search').value='';$('search').hidden=name==='Tables'||$('search').disabled;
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
 if(['Operations','Costs'].includes(tab)){
   const r=await api('admin/operations?month='+month);
   if(ticket!==seq||role!=='admin')return;
   $('rows').replaceChildren();$('stamp').textContent=when(r.checkedAt);
   return operations($('rows'),r)
 }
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
