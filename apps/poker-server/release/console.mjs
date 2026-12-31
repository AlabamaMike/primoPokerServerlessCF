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
    const response = await env.STAFF_SERVICE.fetch(request);
    const result = new Response(response.body, response);
    result.headers.set('Cache-Control', 'private, no-store');
    result.headers.set('X-Content-Type-Options', 'nosniff');
    result.headers.set('Referrer-Policy', 'no-referrer');
    result.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    result.headers.delete('Access-Control-Allow-Origin');
    result.headers.delete('Access-Control-Allow-Credentials');
    return result;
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
#rows svg{width:100%;height:auto;display:block;margin:8px 0 0}.dau{color:#08785a}.mau{color:#95520c}.wau{color:#3263b5}
@media(max-width:650px){section,aside{padding:14px}main{padding:14px 3%}button{padding:9px}nav{gap:6px}td{font-size:13px}}
</style></head><body><header><div><b><em>♠</em> Primo Poker</b><span id="role">Staff operations</span>
<button id="logout" hidden>Sign out</button></div></header>
<main><div role="status" id="notice"></div><section id="login"><h1>Staff sign in</h1><p>Enter the credentials issued for the operations console.</p>
<form id="signin" method="post"><label>Staff username<input name="username" autocomplete="username" required></label>
<label>Staff access key<input name="accessKey" type="password" autocomplete="current-password" required></label>
<label>Authenticator code if enabled<input name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code"></label>
<button class="primary">Sign in</button></form></section>
<div id="workspace" hidden><nav id="nav"></nav>
<section><div class="row"><h1 id="title"></h1><small id="stamp"></small></div>
<form class="row" id="filter"><input aria-label="Search" id="search"><button id="refresh">Refresh</button></form>
<div id="rows"></div><div class="row" id="pager"><button id="prev">Previous</button><button id="next">Next</button></div></section>
<aside id="detail" hidden></aside></div></main>
<script nonce="${nonce}">
'use strict';
const $=id=>document.getElementById(id);
let dailySummary;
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
function reset(){dailySummary=undefined;analyticsQuery='';role=selection='';pending=undefined;seq++;$('workspace').hidden=$('logout').hidden=true;$('login').hidden=false;
 $('role').textContent='Staff operations';for(const key of ['detail','nav','rows'])$(key).replaceChildren();$('search').value=''}
$('logout').onclick=()=>run(async()=>{await api('admin/logout',{});reset()});
$('signin').onsubmit=e=>{e.preventDefault();run(async()=>{
 const form=e.target,credentials=Object.fromEntries(new FormData(form));form.reset();if(!credentials.code)delete credentials.code;
 await show(await api('admin/login',credentials))
})};
async function show(account){
 reset();role=account.role;
 $('role').textContent=account.username+' / '+role;$('workspace').hidden=$('logout').hidden=false;$('login').hidden=true;
 for(const name of ['Tables','Players','Hands',
 ...(['admin','moderator'].includes(role)?['Cases']:[]),
 ...(role!=='finance'?['Clubs','Integrity']:[]),...(role!=='moderator'?['Ledger']:[]),'Security',...(['admin','auditor'].includes(role)?['Audit']:[]),...(role==='admin'?['Analytics','Live Health','Acquisition','Economy','Operations','Costs','Launch Review','Launch Controls']:[])])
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
 const a=node('a','');a.href=url;a.download=name+'-'+(tab==='Analytics'?analyticsQuery.slice(6).replace('&to=','_')||'latest':month)+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),5000)
}
function reportTable(out,name,fields,rows){
 const title=node('div','');title.className='row';
 title.append(node('h2',name),button('CSV',()=>download(name,[fields,...rows])));out.append(title);
 grid(out,fields,rows);
}
function settings(out,policy){
 const box=node('details','');box.append(node('summary','Budget, invoice and rate settings'));
 box.append(node('p','USD per million units or per GB-month. Overrides use [included units, price]. Rates and alert thresholds carry forward from the selected UTC month. Invoices and poker net revenue after refunds apply only to that month. Leave revenue blank when attribution is unknown. Never enter chips or points.'));
 const form=node('form','');
 for(const [key,title] of Object.entries({budget:'Monthly budget USD',fee:'Assigned fixed fee USD',invoice:'Closed month invoice share USD',netRevenueUSD:'Attributable poker net revenue USD',spike:'Volume spike multiplier',silenceHours:'Silence threshold in hours'})){
   const l=node('label',title),input=node('input','');input.type='number';input.name=key;input.step=key==='netRevenueUSD'?'0.01':'any';if(key!=='netRevenueUSD')input.min='0';input.value=policy[key]??'';input.placeholder='Unset';l.append(input);form.append(l)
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
   const last=billing.previous?.lines.filter(x=>x.currency===currency&&x.decimals===group[0].decimals);
   const delta=last?.length?currency+' '+format(total('amount')-last.reduce((n,x)=>n+x.amount,0),group[0].decimals):'—';
   cards(out,{'Invoiced':amount('amount'),'Remaining per Cloudflare':amount('remaining'),'Invoices':total('count'),'Change from prior month · account-wide':delta});
   out.append(node('small','Open months may be incomplete. Invoice changes include other services.'))
 }
 reportTable(out,'Invoice breakdown',['UTC month','Currency','Status','Invoices','Invoiced','Remaining'],
   lines.map(x=>[month,x.currency,x.status,x.count,format(x.amount,x.decimals),format(x.remaining,x.decimals)]))
}
function inboxPanel(out,c){
 const m=c.inbox;if(!m)return;
 out.append(node('h2','Player notifications'));
 const v=m.volumes;
 cards(out,{'Inbox items':count(m.inserted),'Socket updates':count((v.frames||0)+(v.presence_frames||0)),'Push failures':count(v.push_failed||0),'Quiet updates':count(v.quiet||0),'Inbox inserts':money(m.insertUSD),'Socket requests':money(m.socketUSD)});
 out.append(node('p','Socket updates count sends to devices. Offline players sync on reconnect. Cost estimates use one D1 row per item and Durable Object requests for connections and incoming syncs before allowances. Other database work, CPU and duration are included in overall hosting metrics.'));
 reportTable(out,'Notification activity',['Event','Volume'],Object.entries(v));
 if(tab!=='Operations')return;
 const box=node('details','');box.append(node('summary','Send a player notice'));
 const kind=node('select','');
 for(const [value,label] of [['announcement','Announcement'],['service','Service notice']]){
   const option=node('option',label);option.value=value;kind.append(option)
 }
 const target=node('input','');target.placeholder='Player ID';target.setAttribute('aria-label','Player ID');
 const all=node('input','');all.type='checkbox';all.style.display='inline';
 const label=node('label','');label.append(all,' All players with announcements enabled');
 all.onchange=()=>{target.disabled=all.checked};
 const message=node('textarea','');message.maxLength=400;message.rows=3;message.placeholder='Plain text, up to 400 characters';message.setAttribute('aria-label','Player notice');
 let key=crypto.randomUUID(),busy=false;
 for(const field of [all,kind,target,message])field.oninput=()=>{key=crypto.randomUUID()};
 const send=button('Review and send',async()=>{
   const id=target.value.trim(),text=message.value.trim();
   if(busy)return;
   if(!all.checked&&!id)throw Error('Enter a player ID or select all players.');
   if(text.length<3)throw Error('Enter a notice with at least three characters.');
   if(!confirm('Send to '+(all.checked?'all eligible players':id)+'?'+String.fromCharCode(10)+text))return;
   busy=true;send.disabled=true;
   try{
     const r=await api('admin/announcements',{kind:kind.value,message:text,requestId:key,...(all.checked?{}:{playerId:id})});
     await refresh();$('notice').textContent='Notice saved to '+r.queued+' inboxes.';
   } finally{busy=false;send.disabled=false}
 });
 box.append(kind,target,label,message,send);out.append(box)
}
function mailPanel(out,c){
 const m=c.mail;if(!m)return;
 const line=c.base.lines.find(x=>x.metric==='emails');
 const sum=k=>m.daily.length?count(m.daily.reduce((n,r)=>n+r[k],0)):null;
 out.append(node('h2','Email delivery'),node('p','Worker activity covers this environment. Cloudflare delivery for mail.primopoker.club includes both environments. Delivery means the receiving server accepted the message. Last sync '+when(m.collected)+'.'));
 cards(out,{'Worker accepted':count(m.accepted),'Domain delivered':sum('delivered'),'Domain delivery failures':sum('deliveryFailed'),'Estimated remaining emails':count(line?.remaining),'Marginal email cost':money(line?.cost)});
 out.append(node('p','UTC month estimate using accepted messages and shared account usage. The billing cycle, free destinations and delayed provider events can change the final charge.'));
 reportTable(out,'Email activity',['UTC day','Template','Result','Messages'],m.local.map(x=>[x.day,x.kind,x.outcome,x.volume]));
 reportTable(out,'Cloudflare delivery',['UTC day','Delivered','Failed','Rejected','Spam rejected','Other','Account volume estimate'],m.daily.map(x=>[x.day,x.delivered,x.deliveryFailed,x.rejected,x.spamRejected,x.other,x.accountSent]));
}
function healthView(r,day){
 const out=$('rows'),ad=r.admission,c=r.comparison;
 out.replaceChildren();
 $('stamp').textContent=r.environment+' · '+r.version+' · '+when(r.checkedAt)+' · refreshes every 30s while visible';
 function alertLine(text){const p=node('p',text);p.className='alert';out.append(p)}
 const limits=x=>count(x.used)+' / '+(x.cap==null?'∞':count(x.cap));
 out.append(node('h2','Current activity'));
 if(!r.live)alertLine('Directory unavailable. Check Operations before admitting more players.');
 if(r.live?.staleTournaments)alertLine('Stalled tournaments · '+count(r.live.staleTournaments));
 cards(out,{'Players online':count(r.live?.onlinePlayers),'Hands in last hour':count(r.live?.handsLastHour),
   'Running tournaments':count(r.live?.runningTournaments),'Financial freeze':r.financialFreeze?'Active':'Off'});
 const safety=r.safety;
 const control=async body=>{
   await api('admin/operations/control',body);
   if(tab==='Live Health')await refresh()
 };
 out.append(node('h2','Wallet safety hold'));
 if(!safety.hold)alertLine('Wallet unavailable. Safety hold status unknown.');
 else if(safety.hold.incident){
   alertLine('New funding is suspended since '+when(safety.hold.since)+'. Settlements and refunds remain available.');
   out.append(button('Review release',async()=>{
     const reason=prompt('Record remediation and the reason to release this hold.');
     if(!reason)return;
     if(reason.trim().length<5)throw Error('Enter at least five characters.');
     if(confirm('Recheck the live wallet and release this hold only if it reconciles?'))
       await control({action:'release',incident:safety.hold.incident,reason:reason.trim()})
   }))
 }else out.append(node('p','No automatic hold. Manual launch controls remain independent.'));
 out.append(node('h2','Staff email'),node('p','Delivery · '+safety.contact+' · incident changes and one daily UTC summary.'));
 if(safety.contact!=='verified')out.append(button('Verify staff mailbox',async()=>{
   const address=prompt('Enter your dedicated administrator mailbox. Use a separate address from player accounts.');
   if(address&&confirm('Send a verification code to '+address.trim()+'?'))await control({action:'verify',address:address.trim()})
 }));
 if(safety.contact==='pending')out.append(button('Enter verification code',async()=>{
   const code=prompt('Paste the code from your staff email.');
   if(code)await control({action:'confirm',code:code.trim()})
 }));
 if(safety.contact!=='off')out.append(button('Remove staff mailbox',async()=>{
   if(confirm('Stop sending operations email to your mailbox and remove its queue?'))await control({action:'remove'})
 }));
 if(safety.deliveries.length)grid(out,['Message','Status','Updated or next attempt'],safety.deliveries.map(d=>[d.kind,d.state,when(d.updated)]));
 out.append(node('h2','Admission limits'),node('p','Registration is '+r.registration+'. Review limits in Launch Controls.'));
 grid(out,['Measure','Used / limit','Remaining','Status'],[
   ['Signups today · UTC',limits(ad.registrations),count(ad.registrations.remaining),ad.registrations.state],
   ['Concurrent players',limits(ad.players),count(ad.players.remaining),ad.players.state]
 ]);
 for(const warning of ad.warnings)alertLine(warning);
 out.append(node('h2','Hourly checks'),node('p','Last snapshot · '+when(r.snapshotAt)+' · '+(r.snapshotBuild||'no build')));
 if(!r.fresh)alertLine('Snapshot missing or stale. Verify the hourly monitoring job.');
 else if(!r.current)alertLine('Waiting for a snapshot from this build.');
 cards(out,{'Wallet reconciliation':r.wallet==null?'Unknown':r.wallet?'Passed':'Investigate',
   'Monthly forecast':money(r.spend.forecast),'Monthly budget':money(r.spend.budget),'Budget status':r.spend.state});
 if(r.alerts.length)alertLine('Last snapshot alerts · '+r.alerts.join(' · '));
 out.append(node('h2','Build comparison'));
 if(c?.state==='compared'){
   const pct=n=>(100*n).toFixed(2)+'%';
   out.append(node('p',c.version+' compared with '+c.baseline+' · prior → current. Slow requests took over 500 ms.'));
   grid(out,['Workload','Samples','Error rate','Slow rate','Review'],c.workloads.map(w=>[
    w.workload,count(w.previous.samples)+' → '+count(w.current.samples),pct(w.previous.errorRate)+' → '+pct(w.current.errorRate),
    pct(w.previous.slowRate)+' → '+pct(w.current.slowRate),[w.errors?'Errors':'',w.latency?'Latency':''].filter(Boolean).join(', ')||'—'
   ]))
 }else out.append(node('p',c?.state==='closed'?'The first 24 full hours after deployment have ended.':c?.state==='insufficient'?'Waiting for comparable traffic on both builds.':'No current comparison. Check the release proof and snapshot.'));
 if(!day)return;
 out.append(node('h2','Daily summary · '+day.date+' UTC'),
   node('p',day.snapshots+' of 24 hourly snapshots · '+count(day.traffic?.hours)+' hours with invocation data · sampled estimates'));
 if(day.missingHours)alertLine('Missing '+day.missingHours+' hourly snapshots. Peaks and incidents may be incomplete.');
 cards(out,{'Peak online':count(day.peakPlayers),'Peak funded seats':count(day.peakSeats),'Peak sockets':count(day.peakSockets),
   'Estimated calls':count(day.traffic?.calls),'Errors':count(day.traffic?.errors),'Estimated slow calls':count(day.traffic?.slow)});
 if(day.incidents.length)grid(out,['Incident','Hours observed'],day.incidents.map(i=>[i.alert,i.hours]));
 else out.append(node('p',day.snapshots?'No alerts in available snapshots.':'No incident evidence for this day.'));
 out.append(button('Download daily summary',()=>{
   const url=URL.createObjectURL(new Blob([JSON.stringify(day,null,2)],{type:'application/json'}));
   const a=node('a','');a.href=url;a.download='operations-'+r.environment+'-'+day.date+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),5000)
 }))
}

function operations(out,r){
 const {live:l,platform,finance:f,costs:c}=r,rooms=platform?.rooms;
 const bar=node('div','');bar.className='row';const date=node('input','');date.type='month';date.value=month;date.max=new Date().toISOString().slice(0,7);date.setAttribute('aria-label','Report month');
 date.onchange=()=>{if(date.value){month=date.value;run(refresh)}};
 bar.append(date,node('small',r.environment+' · '+r.version+' · UTC · live counters at last refresh'));out.append(bar);
 if(r.alerts.length){const msg=node('p',r.alerts.join(' · '));msg.className='alert';out.append(msg)}
 if(tab==='Operations'){
   out.append(node('h2','Live readiness checks'));
   const status=ok=>ok?'Pass':'Review';
   cards(out,{'Wallet reconciliation':status(r.readiness?.wallet),'Table and event progress':status(r.readiness?.games),'Recovery points within 36 hours':status(r.readiness?.backups)});
   out.append(node('p','These checks reflect current operations. See the release run for restore exercises, access checks and load tests.'));
   cards(out,{'Online players':l?.onlinePlayers,'Active seats':rooms?.activeSeats,'Sockets':rooms?.sockets,'Spectators':rooms?.spectators,'Running tables':rooms?.runningTables,'Waiting rooms':rooms?.waitingRooms,'Tournaments':l?.runningTournaments,'Hands last hour':l?.handsLastHour});
   out.append(node('h2','Recovery and incident history'),node('p','Latest Cloudflare recovery checks. Separate restore points require reconciliation before resuming play.'));
   cards(out,{'D1 integrity and bookmark':when(r.recovery?.checked),'Wallet and directory bookmarks':when(r.recovery?.objectsChecked)});
   out.append(button('Check object backups',()=>run(async()=>{await api('admin/operations/checkpoint',{});await refresh()})));
   reportTable(out,'Incident history',['UTC','Build','Alerts'],r.trend.filter(x=>x.alerts.length).map(x=>[new Date(x.created).toISOString().slice(0,16),x.release,x.alerts.join(' · ')]));
   reportTable(out,'Hourly capacity',['UTC','Online','Sockets','Active seats','Tables','Events'],r.trend.map(x=>[new Date(x.created).toISOString().slice(0,16),x.online,x.sockets,x.seats,x.tables,x.tournaments]));
   out.append(node('h2','Play chips'),node('p','Latest snapshots compared with balances and holds. See Ledger for the full retained history and legacy checks.'));
   if(f){
     cards(out,{'Gross':count(f.gross),'Available':count(f.available),'Held':count(f.held),'Open holds':f.holds,'Ledger differences':f.discrepancies,'Invalid balances':f.invalid,'Missing modern snapshot':f.unverified,'History anomalies':f.history?.anomalies,'Pending over 5 min':r.pending});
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
   const e=c.playerEconomics;
   if(e){
     out.append(node('h2','Hosting contribution per active player'),
       node('p','Distinct players dealt a hand in this UTC month. Costs use '+({invoice_share:'the assigned invoice share',estimate:'the allocated estimate',unavailable:'unavailable inputs'}[e.basis])+'. Contribution subtracts hosting only. Missing revenue stays unknown.'));
     cards(out,{'Active players':e.activePlayers??'—','Hosting / player':money(e.hostingPerPlayerUSD),'Net revenue / player':money(e.revenuePerPlayerUSD),'Contribution / player':money(e.contributionPerPlayerUSD),'Total contribution':money(e.contributionUSD),'Margin':e.marginPercent==null?'—':e.marginPercent.toFixed(2)+'%'});
   }
   settings(out,c.policy);
   reportTable(out,'Largest variable costs',['Resource','Allocated USD','Marginal USD'],(c.topCosts||[]).map(x=>[x.metric,x.allocation,x.cost]));
   if(!c.topCosts?.length)out.append(node('p','No measured variable overages for this period.'));
   reportTable(out,'Highest CPU usage',['Workload','Estimated CPU ms'],c.topCpu||[]);
   out.append(node('p','Active players are distinct participants dealt into a hand this month. Per-player costs are unavailable outside the activity window.'));
   reportTable(out,'Resource costs',['Meter','Poker units','Other usage','Included','Rate','Marginal USD','Allocated USD'],c.base.lines.map(x=>[x.metric,x.units,x.other,x.included,x.rate,x.cost,x.allocation]));
   out.append(node('p','Blended ratios use all measured hosting costs. Active time counts dealt seats and tables during completed hands. Projections assume linear traffic, constant storage and unchanged other workloads. Low confidence until representative traffic is measured.'));
   reportTable(out,'Unit economics',['Unit','Quantity','Marginal USD','Allocated USD'],c.units.map(x=>[x.unit,x.quantity,x.marginal,x.allocated]));
   reportTable(out,'Monthly active player scenarios',['Players','Monthly USD'],c.activeScenarios.map(x=>[x.players,x.usd]));
   reportTable(out,'Concurrency scenarios',['Players','Monthly USD','First allowance'],c.scenarios.map(x=>[x.players,x.usd,x.firstLimit]));
   reportTable(out,'Tournament fields',['UTC day','Field size','Completed','Entrants'],c.events.map(x=>[new Date(x.day*86400000).toISOString().slice(0,10),x.field,x.tournaments,x.entries]));
 }
 inboxPanel(out,c);
 mailPanel(out,c);
 reportTable(out,'Release comparison',['Build','Samples','Est. calls','CPU ms per 1,000','Mean wall ms','Over 500 ms','Errors'],(c.releases||[]).map(x=>[x.release,x.samples,x.calls,count(x.cpuPerThousand),count(x.meanWall),x.slow,x.errors]));
 reportTable(out,'Workload profile',['Workload','Build','Samples','Est. calls','CPU ms','Average wall ms','Peak ms','Over 500 ms','Errors','Rollup writes'],c.workloads.map(w=>[w.workload,w.release,w.samples,w.calls,w.cpu,Math.round(w.elapsed/w.calls),w.peak,w.slow,w.errors,w.updates]));
 reportTable(out,'D1 operations',['UTC day','Operation','Queries','Rows read','Rows written','Time ms'],c.queries.map(q=>[q.day,q.name,q.count,q.rowsRead,q.rowsWritten,q.queryDurationMs]));
 reportTable(out,'Weekly totals',['From Monday','Requests','Hands','Events','Errors'],c.weeks.map(w=>[w.week,w.calls,w.hands,w.tournaments,w.errors]));
 reportTable(out,'Daily usage',['UTC day','Source','Requests','Sample estimate','CPU ms','Errors','Hands','Events'],c.daily.map(d=>[d.day,d.source,d.requests,d.estimatedCalls,d.cpuMs,d.errors,d.hands,d.tournaments]))
}

let analyticsQuery='';
function activityChart(out,days){
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
 svg.setAttribute('viewBox','0 0 840 205');
 svg.setAttribute('role','img');svg.setAttribute('aria-label','Daily, weekly and monthly active players. Values in Player activity below.');
 const add=(name,attrs,text)=>{
   const el=document.createElementNS(svg.namespaceURI,name);
   for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));
   if(text!=null)el.textContent=text;svg.append(el);return el
 };
 const colors={mau:'#ba6d16',wau:'#3263b5',dau:'#08785a'};
 const peak=Math.max(2,Math.ceil(Math.max(...days.map(d=>d.mau))/2)*2);
 const x=i=>days.length===1?435:60+750*i/(days.length-1);
 const y=n=>164-142*n/peak;
 for(const n of [0,peak/2,peak]){
   add('line',{x1:58,x2:815,y1:y(n),y2:y(n),stroke:'#d5e6e0'});
   add('text',{x:48,y:y(n)+5,'text-anchor':'end',fill:'#48665e','font-size':14},count(n))
 }
 const legend=node('div','');legend.className='row';
 for(const [k,color] of Object.entries(colors)){
   const label=node('strong','● '+({dau:'Daily',wau:'7 days',mau:'30 days'})[k]);
   label.className=k;legend.append(label);
   add('polyline',{points:days.map((d,i)=>x(i)+','+y(d[k])).join(' '),stroke:color,'stroke-width':3,'stroke-linejoin':'round',fill:'none'});
   days.forEach((d,i)=>{
     const point=add('circle',{cx:x(i),cy:y(d[k]),r:3.5,fill:color});
     const title=document.createElementNS(svg.namespaceURI,'title');title.textContent=d.day+' · '+k.toUpperCase()+' '+d[k];point.append(title);
   })
 }
 days.forEach((d,i)=>{if(i===0||i===days.length-1||i%Math.ceil(days.length/6)===0&&days.length-i>2)
   add('text',{x:x(i),y:190,'text-anchor':'middle',fill:'#48665e','font-size':14},d.day.slice(5))});
 out.append(legend,svg)
}
function analyticsView(r,ops){
 const out=$('rows');out.replaceChildren();$('stamp').textContent=when(r.checkedAt);
 const pct=v=>v==null?'—':(100*v).toFixed(1)+'%';
 const seconds=v=>v==null?'—':(v/1000).toFixed(1)+' s';
 const bar=node('div','');bar.className='row';
 const date=(title,value)=>{
   const label=node('label',title+' '),input=node('input','');input.type='date';input.value=value;
   input.max=new Date(r.checkedAt).toISOString().slice(0,10);
   input.min=new Date(r.checkedAt-59*86400000).toISOString().slice(0,10);
   label.append(input);bar.append(label);return input
 };
 const a=date('From UTC',r.from),b=date('Through UTC',r.to);
 const apply=button('Apply dates',async()=>{
   const diff=b.valueAsNumber-a.valueAsNumber;
   if(!a.value||!b.value||!a.checkValidity()||!b.checkValidity()||diff<0||diff>=31*86400000)throw Error('Choose 1 to 31 dates within the last 60 days.');
   analyticsQuery='?from='+a.value+'&to='+b.value;await refresh()
 });apply.className='primary';
 bar.append(apply,button('Latest 14 days',()=>{analyticsQuery='';return refresh()}),button('Latest 31 days',()=>{
   const iso=delta=>new Date(r.checkedAt-delta*86400000).toISOString().slice(0,10);
   analyticsQuery='?from='+iso(30)+'&to='+iso(0);return refresh()
 }));
 out.append(bar,node('p','UTC · '+r.version+(r.partial?' · Today is in progress.':'')+' Active means dealt into a completed hand. Rolling totals end on the selected date.'));
 if(ops?.alerts.length){const banner=node('p',ops.alerts.join(' · '));banner.className='alert';out.append(banner)}
 const d=r.daily.at(-1);
 cards(out,{'Last day':count(d.dau),'Last 7 days':count(d.wau),'Last 30 days':count(d.mau),'Active in selection':count(r.active)});
 activityChart(out,r.daily);
 reportTable(out,'Player activity',['UTC date','Registered','Daily','7 days','30 days','New active','Returning','Player hands'],r.daily.map(x=>[x.day,x.registered,x.dau,x.wau,x.mau,x.newPlayers,x.returning,x.seatHands]));
 out.append(node('h2','Play sessions'));
 cards(out,{'Sessions':count(r.sessions),'Average duration':seconds(r.averageSessionMs),'Hands per session':count(r.handsPerSession),'Inactive this week':pct(r.inactivityRate)});
 out.append(node('p','Sessions split at midnight UTC or after 30 minutes without a completed hand. Of '+r.priorWeek+' players active in the previous seven days, '+r.inactive+' did not play in the latest seven.'));
 const f=r.funnel;
 out.append(node('h2','Registration and retention'));
 cards(out,{'Registered':count(f.registered),'Email verified':count(f.verified),'Played a hand':count(f.converted),'Conversion':pct(f.conversion)});
 reportTable(out,'Return after signup',['Day','Eligible','Returned','Retention'],f.retention.map(v=>[v.day,v.eligible,v.retained,pct(v.rate)]));
 out.append(node('p','Only signups in this range count. Verification reflects current status and is optional. Choose 31 days to see day 30. Each return rate includes players whose target date has arrived. Feature columns count distinct players. A player can use multiple features.'));
 reportTable(out,'Invitation groups',['Group','Signups','Verified','Played','Conversion','D1','D7','D30','Cash','Tournaments','Clubs','Omaha'],r.cohorts.map(c=>[c.cohort??'No invite',c.registered,c.verified,c.converted,pct(c.conversion),...c.retention.map(v=>pct(v.rate)),c.cash,c.tournament,c.club,c.omaha]));
 out.append(node('h2','Seat experience'));
 const s=r.seats;
 if(s){
   cards(out,{'First deal wait':seconds(s.avgWaitMs),'Cash occupancy':pct(s.occupancy),'Left before deal':pct(s.abandonment),'Automatic folds':count(s.autoFolds),
   'Cash joins':count(s.joins),'First deals':count(s.dealt),'Last socket lost':count(s.disconnects),'Reconnections':count(s.reconnects)});
   out.append(node('p','Cash waits end at the first deal. Occupancy samples seats at each deal. Disconnects, reconnects and automatic folds include tournaments. Seat counters began with Phase 7B.'))
 }else out.append(node('p','No seat counters for this period.'));
 reportTable(out,'Popular games',['Game','Format','Big blind','Hands'],r.games.map(g=>[g.variant,g.format,g.blind,g.hands]));
 reportTable(out,'Tournaments created',['Format','Events','Entries','Seat fill','Completed','Cancelled','Completion'],r.tournaments.map(t=>[t.format,t.events,t.entries,pct(t.fill),t.completed,t.cancelled,pct(t.completion)]));
 out.append(node('p','Tournament values reflect current fields for events created in the selected period. Completion covers closed events.'));
 reportTable(out,'Player feedback',['Release','Category','Area','Reports','Ratings','Mean rating'],r.feedback.map(x=>[x.release,x.category,x.area,x.reports,x.rated,count(x.rating)]));
 out.append(button('Open support cases',()=>openTab('Cases')));
 reportTable(out,'Release performance',['Release','Samples','Est. calls','Errors','Slow >500 ms','Mean wall ms','Mean CPU ms'],r.releases.map(x=>[x.release,x.samples,x.calls,x.errors,x.slow,count(x.wallMs),count(x.cpuMs)]));
 reportTable(out,'Authentication attempts',['Release','Registrations','Failed signups','Sign-ins','Failed sign-ins'],r.releases.filter(x=>x.registrations+x.registrationFailures+x.logins+x.loginFailures).map(x=>[x.release,x.registrations,x.registrationFailures,x.logins,x.loginFailures]));
 out.append(node('p','Traffic estimates use sampled traces. Sign-in and registration outcomes are unsampled from Phase 7B. They include retries.'));
 out.append(node('h2','Cloudflare costs · '+r.to.slice(0,7)));
 if(ops){
   out.append(node('p','Calendar month containing the end date. Costs are blended estimates in USD. Forecasts scale measured traffic per distinct player with fixed storage and shared allowances. Partial months have lower confidence.'));
   reportTable(out,'Unit costs',['Unit','Quantity','Allocated USD','Marginal USD'],ops.costs.units.map(x=>[x.unit,x.quantity,x.allocated,x.marginal]));
   reportTable(out,'Monthly active player scenarios',['Players','Projected USD'],ops.costs.activeScenarios.map(x=>[x.players,x.usd]))
 }else out.append(node('p','Cost and alert data unavailable. Check Operations.'));
}

function launchReview(r){
 const out=$('rows'),s=r.signals;
 out.replaceChildren();$('stamp').textContent=when(r.checkedAt);
 out.append(node('h2','Public launch assessment'),node('p','Recording a decision leaves player access and launch controls unchanged. A ready decision lasts up to 24 hours. Refresh before rollout.'));
 cards(out,{'Assessment':r.status.toUpperCase(),'Environment':r.environment,'Worker':r.version,'Policy revision':r.policyRevision,'Registration':r.registration,'Daily signups':s.registered+' / '+(r.limits.daily??'∞'),'Seated players':s.concurrent+' / '+(r.limits.concurrent??'∞'),'Admin MFA':s.enrolled+' / '+s.administrators,'Unresolved cases':s.cases});
 const proof=r.release;
 grid(out,['Live check','Result'],[
   ['Staging verification',s.releaseVerified?'Passed · '+when(proof.verified)+' · run '+proof.run:'Pending for this build'],
   ['Wallet reconciliation',s.wallet?'Passed':'Investigate'],
   ['Tables and tournaments',s.games?'Passed':'Investigate'],
   ['Recovery checks',s.backups?'Passed':'Investigate'],
   ['Last Operations snapshot',when(s.snapshot)]
 ]);
 for(const [title,list] of [['Blockers',r.blockers],['Warnings',r.warnings]]){
   out.append(node('h3',title+' ('+list.length+')'));
   for(const text of list)out.append(node('p',text))
 }
 out.append(button('Download evidence',()=>{
   const {history,previous,...safe}=r;
   const url=URL.createObjectURL(new Blob([JSON.stringify(safe,null,2)],{type:'application/json'}));
   const a=node('a','');a.href=url;a.download='launch-'+r.environment+'-'+r.version+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),5000)
 }),node('h2','Operator checklist'));
 const controls={};
 for(const [key,title] of Object.entries({
   frontend:'Player sign-in, cash games, tournaments and mobile reconnect verified',
   compliance:'Public terms, privacy and responsible play reviewed',
   support:'Support, moderation and incident contacts staffed',
   rollback:'Rollback versions, recovery evidence and stop criteria confirmed',
   alerts:'Costs, remaining capacity and all warnings reviewed'
 })){
   const label=node('label',''),box=node('input','');box.type='checkbox';
   controls[key]=box;label.append(box,document.createTextNode(' '+title));out.append(label,node('br',''))
 }
 const reason=node('input','');reason.maxLength=300;reason.placeholder='Reason for decision';reason.setAttribute('aria-label','Reason for decision');
 const save=async decision=>{
   if(reason.value.trim().length<3)throw Error('Enter a reason for the launch review.');
   const checklist=Object.fromEntries(Object.entries(controls).map(([key,box])=>[key,box.checked]));
   if(decision==='ready'&&!Object.values(checklist).every(Boolean))throw Error('Complete every checklist item.');
   if(!confirm('Record '+decision+' for '+r.environment+' build '+r.version+'?'))return;
   const {version,previous,proof,policyRevision,warnings}=r;
   await api('admin/launch-review',{decision,reason:reason.value,checklist,version,previous,proof,policyRevision,warnings});
   if(tab==='Launch Review'&&role==='admin')await refresh()
 };
 const approve=button('Record ready',()=>save('ready'));approve.disabled=!!r.blockers.length;
 out.append(reason,button('Record hold',()=>save('hold')),approve,node('h2','Recent decisions'));
 grid(out,['Time','Build','Policy','Decision','Reason'],r.history.map(h=>[when(h.created),h.version,h.policyRevision,h.decision,h.reason]))
}

function economyView(r){
 const out=$('rows'),f=r.flow,s=r.inventory,p=r.policy;
 out.replaceChildren(node('h2','Reward points and inventory'));
 cards(out,{'Points outstanding':count(s.points),'Active premium':s.premium,'Cosmetics':s.cosmetics,
 'Tickets including holds':s.tickets,'Held tickets':s.held,'Ticket chips settled':f.entryChips});
 out.append(node('p','Inventory reconciliation · '+(r.reconciled?'matched':'mismatch')+' · '+count(r.sequence)+' entries. Last expiry scan · '+(r.lastSweep?when(r.lastSweep):'none')));
 grid(out,['Admin grants','Earned','Spent','Refunded','Items issued','Returned','Expired','Tickets used'],
 [[f.granted,f.earned,f.spent,f.refunded,f.issued,f.returned,f.expired,f.used]]);
 out.append(node('h2','Revenue'),node('p','Real-money checkout is disabled. Reward points and play chips have no cash value.'));
 const money=c=>(c/100).toLocaleString('en-US',{style:'currency',currency:r.revenue.currency});
 cards(out,{'Gross receipts':money(r.revenue.grossCents),'Cash refunds':money(r.revenue.refundCents),'Net revenue':money(r.revenue.netCents)});
 out.append(node('h2','Products · lifetime'));
 grid(out,['Product','Issued','Points spent','Points refunded','Returned','Expired','Used'],
 Object.entries(f.products).map(([name,v])=>[name,v.issued,v.spent,v.refunded,v.returned,v.expired,v.used]));
 out.append(node('h2','Redemption controls'),node('p',(p.enabled?'Enabled':'Paused')+' · revision '+p.revision+
 (p.review?' · terms review '+p.review:'')));
 const inputs=node('div','');inputs.className='row';out.append(inputs);
 const field=(label,type='text')=>{const w=node('label',label),i=node('input','');i.type=type;w.append(i);inputs.append(w);return i};
 const note=field('Economy change reason'),review=field('Reviewed terms reference');
 const submit=async (body,message)=>{
   body.reason=note.value.trim();
   if(body.reason.length<5)throw Error('Enter an economy change reason.');
   if(body.enabled&&body.review.length<5)throw Error('Record the reviewed commercial terms first.');
   const signature=JSON.stringify(body);
   if(pending&&pending.signature!==signature)throw Error('Resolve the previous request first.');
   if(!confirm(message))return;
   pending=pending||{signature,key:crypto.randomUUID()};
   try{await api('admin/economy',{...body,idempotencyKey:pending.key});pending=undefined}
   catch(err){if([400,403,404,409].includes(err.status))pending=undefined;throw err}
   if(tab==='Economy')await refresh()
 };
 out.append(button(p.enabled?'Pause redemptions':'Enable point redemption',()=>submit({
  action:'policy',enabled:!p.enabled,revision:p.revision,review:p.enabled?null:review.value.trim()
 },p.enabled?'Pause new redemptions and ticket entries?':'Confirm commercial terms review and enable play-only point redemptions?')));
 const player=field('Recipient player UUID'),points=field('Reward points · 1 to 5,000','number');
 out.append(button('Grant points',()=>{
   const amount=Number(points.value);
   if(!player.value.trim()||!Number.isInteger(amount)||amount<1||amount>5000)throw Error('Enter a recipient and 1 to 5,000 points.');
   return submit({action:'grant',player:player.value.trim(),points:amount},'Grant '+amount+' reward points to '+player.value.trim()+'?')
 }));
 out.append(node('h2','30 UTC days'));
 grid(out,['Date','Grants','Earned','Spent','Refunded','Expired','Tickets used','Play chips funded'],
 r.daily.map(d=>[d.date,d.granted,d.earned,d.spent,d.refunded,d.expired,d.used,d.entryChips]));
}

function acquisitionView(r){
 const out=$('rows');
 out.replaceChildren(node('h2','Acquisition cohorts'));
 const total=k=>r.cohorts.reduce((n,row)=>n+row[k],0);
 const pct=n=>(n*100).toFixed(1)+'%';
 cards(out,{'Signups · 30 UTC days':total('signups'),'Verified now':total('verified'),
   'Qualified claims':total('qualified'),'Paid conversions':total('converted')});
 out.append(node('p','Conversion is the share of signups paid a campaign reward. Each row groups players by signup date and source.'));
 grid(out,['Date · UTC','Source','Campaign','Signups','Verified','Qualified','Paid','Conversion'],
   r.cohorts.map(c=>[c.day,c.channel,c.campaign,c.signups,c.verified,c.qualified,c.converted,c.campaign?pct(c.conversion):'—']));
 const section=node('section',''),inputs=node('div','');inputs.className='row';
 section.append(node('h2','Campaign ledger'),node('p','The ledger compares posted wallet credits with acknowledged awards. Pending receipts are retried every ten minutes. Pausing blocks new signups with this code and new claims.'));
 const field=(label,type,value)=>{
   const w=node('label',label),i=node('input','');i.type=type;i.value=value??'';w.append(i);inputs.append(w);return i
 };
 const reason=field('Campaign change reason','text');
 const save=async body=>{
   if(reason.value.trim().length<3)throw Error('Enter a campaign change reason.');
   if(!confirm('Apply this change to '+body.code+'?'))return;
   await api('admin/acquisition',{...body,reason:reason.value.trim()});
   if(tab==='Acquisition'){offset=0;await refresh()}
 };
 section.append(inputs);
 grid(section,['Code','Title','Start','End','Welcome','Referral','Per sponsor','Reserved / cap','Paid','Wallet chips','Receipt check','State','Action'],r.campaigns.map(c=>{
   const state=c.ends<=Date.now()?'Ended':c.paused?'Paused':c.reserved>=c.capacity?'Full':c.starts>Date.now()?'Scheduled':'Active';
   return [c.code,c.title,when(c.starts),when(c.ends),c.welcome,c.bonus,c.perSponsor,c.reserved+' / '+c.capacity,c.paid,
     c.ledger.welcome+c.ledger.bonus,c.reconciliation,state,state==='Ended'?'—':button(c.paused?'Resume':'Pause',()=>save({action:'pause',code:c.code,revision:c.revision,paused:!c.paused}))]
 }));
 if(r.offset)section.append(button('Previous campaigns',()=>{offset-=25;return refresh()}));
 if(r.hasMore)section.append(button('More campaigns',()=>{offset+=25;return refresh()}));
 out.append(section);
 const form=node('section',''),fields=node('div','');fields.className='row';
 form.append(node('h2','New campaign'),node('p','Set the reason above. Times are local. Leave the start blank for immediate enrollment. Codes, dates and awards cannot be edited after creation.'),fields);
 const input=(label,type='text',value)=>{
   const i=field(label,type,value);fields.append(i.parentElement);return i
 };
 const code=input('Campaign code'),title=input('Campaign title'),start=input('Starts','datetime-local'),end=input('Ends','datetime-local');
 const welcome=input('Welcome chips','number',100),bonus=input('Referral chips','number',50),cap=input('Maximum awards','number',100),per=input('Per sponsor','number',5);
 const maximum=node('p','');
 const update=()=>{maximum.textContent='Maximum issuance · '+count((Number(welcome.value)+Number(bonus.value))*Number(cap.value))+' play chips'};
 fields.oninput=update;update();
 form.append(maximum,button('Create campaign',()=>{
   if(!code.value.trim()||!title.value.trim()||!end.value)throw Error('Enter a campaign code, title and end time.');
   return save({action:'create',code:code.value,title:title.value,starts:start.value?Date.parse(start.value):undefined,ends:Date.parse(end.value),
     welcome:Number(welcome.value),bonus:Number(bonus.value),capacity:Number(cap.value),perSponsor:Number(per.value)})
 }));out.append(form)
}

function launchView(r){
 const out=$('rows'),p=r.policy,version=r.status.revision;
 out.replaceChildren();
 const live=node('div',''),warning=node('p',''),reason=node('input','');
 reason.maxLength=300;reason.placeholder='Required for every change';
 out.append(live,warning);
 const render=(c,now,v)=>{
   $('stamp').textContent=when(now);live.replaceChildren();
   cards(live,{'Registrations today · UTC':c.registeredToday+' / '+(p.registrationsPerDay??'∞'),'Concurrent players':c.concurrentPlayers+' / '+(p.concurrentPlayers??'∞'),'Funded seats':c.fundedSeats,'Revision':v});
   warning.textContent=v!==version?'Policy changed. Refresh before editing.':p.maintenance?.end>now?
     (p.maintenance.start>now?'Scheduled for '+when(p.maintenance.start):'Maintenance active')+' until '+when(p.maintenance.end)+' · '+p.maintenance.message:'No maintenance scheduled.';
   warning.className=p.maintenance?.end>now||v!==version?'alert':'';
 };
 render(r.counts,r.status.serverTime,version);
 const timer=setInterval(()=>{if(!live.isConnected||!role){clearInterval(timer);return}
   if(!document.hidden)api('admin/launch?counts=1').then(c=>{if(live.isConnected)render(c,c.now,c.revision)}).catch(()=>{warning.textContent='Unable to refresh counts. Reload this page.'})
 },15000);
 const label=(box,name,field)=>{const l=node('label',name);l.append(field);box.append(l);return field};
 const field=(box,name,type,value)=>{const input=node('input','');input.type=type;
   if(type==='checkbox')input.checked=value;else input.value=value??'';
   if(type==='number')input.min=1;
   return label(box,name,input)};
 const section=title=>{const box=node('section','');box.append(node('h2',title));out.append(box);return box};
 const row=box=>{const line=node('div','');line.className='row';box.append(line);return line};
 const box=section('Player access'),settings=row(box),mode=label(settings,'Registration ',node('select',''));
 for(const option of ['open','invite','closed'])mode.add(new Option(option==='invite'?'Invite only':option,option));
 mode.value=p.registration;
 const daily=field(settings,'Daily limit','number',p.registrationsPerDay),cap=field(settings,'Concurrent players','number',p.concurrentPlayers);
 box.append(node('p','Blank limits are unlimited. Each player with funded seats counts once.'));
 const flags=row(box),toggles={};
 for(const [id,title] of Object.entries({newTables:'New cash tables',tournaments:'Tournament entry',transfers:'Transfers',deposits:'Deposits',chat:'Chat'}))
   toggles[id]=field(flags,title,'checkbox',p.features[id]);
 const freeze=field(box,'Suspend financial operations','checkbox',p.financialFreeze);
 box.append(node('p','Settlement and tournament refunds remain available during a freeze.'));
 const groups=section('Early access');
 groups.append(node('p','Allow an invitation group to use selected features while those switches are off.'));
 const rows=[];
 function group(name,selected){
   const line=row(groups),id=field(line,'Group','text',name),checks={};
   for(const f of Object.keys(toggles))checks[f]=field(line,f,'checkbox',selected.includes(f));
   rows.push({id,checks});line.append(button('Remove',()=>line.remove()))
 }
 for(const [id,list] of Object.entries(p.cohorts))group(id,list);
 groups.append(button('Add group',()=>group('',[])));
 const schedule=section('Maintenance'),times=row(schedule);
 const local=t=>t?new Date(t-new Date(t).getTimezoneOffset()*60000).toISOString().slice(0,16):'';
 const start=field(times,'Start · local time','datetime-local',local(p.maintenance?.start)),end=field(times,'End · local time','datetime-local',local(p.maintenance?.end)),
 message=field(schedule,'Player announcement','text',p.maintenance?.message);
 message.maxLength=240;
 schedule.append(node('p','Cash tables finish the hand and settle. Tournaments pause between hands.'));
 schedule.append(button('Start now',()=>{start.value=local(Date.now());if(!(Date.parse(end.value)>Date.now()))end.value=local(Date.now()+3600000)}),
 button('Clear schedule',()=>{start.value=end.value=message.value=''}));
 label(out,'Reason for audit log',reason);
 const change=async data=>{
   if(reason.value.trim().length<3){reason.focus();throw Error('Enter a reason for the audit log.')}
   if(data.action==='publish'&&!confirm('Publish this policy to all players?'))return;
   const result=await api('admin/launch',{...data,reason:reason.value.trim()});
   if(tab==='Launch Controls'){
     await refresh();
     $('notice').textContent=result.code?'Copy this invitation now. It will only be displayed once. '+result.code:
       result.notified===false?'Saved. Announcement delivery failed. Republish to retry.':'Change saved.';
     $('notice').scrollIntoView()
   }
 };
 const publish=button('Publish settings',()=>{
   const entries=rows.filter(g=>g.id.isConnected).map(g=>[g.id.value.trim(),Object.keys(g.checks).filter(k=>g.checks[k].checked)]);
   if(new Set(entries.map(x=>x[0])).size!==entries.length)throw Error('Group names must be unique.');
   const maintenance=start.value||end.value||message.value?{start:Date.parse(start.value),end:Date.parse(end.value),message:message.value}:null;
   if(maintenance&&!(maintenance.end>maintenance.start))throw Error('Choose a valid maintenance interval.');
   return change({action:'publish',revision:version,policy:{registration:mode.value,registrationsPerDay:daily.value?Number(daily.value):null,
     concurrentPlayers:cap.value?Number(cap.value):null,features:Object.fromEntries(Object.entries(toggles).map(([k,v])=>[k,v.checked])),
     financialFreeze:freeze.checked,maintenance,cohorts:Object.fromEntries(entries)}})
 });
 publish.className='primary';out.append(publish);
 const invites=section('Invitations'),fields=row(invites),cohort=field(fields,'Group','text','beta'),max=field(fields,'Uses','number',1),expiry=field(fields,'Expires · local time','datetime-local',local(Date.now()+86400000));
 invites.append(button('Issue code',()=>change({action:'invite',cohort:cohort.value,maxUses:Number(max.value),expires:Date.parse(expiry.value)})));
 const uses=node('div','');
 grid(invites,['ID','Group','Used','Expires','Status','Players'],r.invites.map(i=>[i.id,i.cohort,i.uses+' / '+i.maxUses,when(i.expires),i.revoked?'Revoked':i.expires<=Date.now()?'Expired':i.uses>=i.maxUses?'Used':button('Revoke',()=>change({action:'revoke',id:i.id})),
 button('View',async()=>{const data=await api('admin/launch?invite='+i.id);uses.replaceChildren();grid(uses,['Recent redemptions','Time'],data.map(u=>[u.username,when(u.redeemed)]))})]));
 invites.append(uses);
 const history=section('Policy history');
 grid(history,['Revision','When','Reason','Settings','Restore'],[...r.history,{revision:0,reason:'Open defaults'}].map(h=>{
   const view=node('details','');view.append(node('summary','View'),node('code',h.policy||'All enabled, no limits'));
   return [h.revision,when(h.created),h.reason,view,h.revision===version?'Current':button('Restore',()=>{
     if(confirm('Restore revision '+h.revision+' for all players?'))return change({action:'rollback',revision:version,target:h.revision})
   })]
 }))
}

function openTab(name){
 $('search').disabled=$('pager').hidden=['Analytics','Live Health','Acquisition','Economy','Operations','Costs','Security','Launch Review','Launch Controls'].includes(name);
 tab=name;offset=0;selection=filter='';$('detail').hidden=true;$('search').value='';$('search').hidden=name==='Tables'||$('search').disabled;
 $('search').placeholder=name==='Clubs'?'Club ID':name==='Players'?'Username or player ID':name==='Cases'?'Case or player ID':['Integrity','Ledger','Audit'].includes(name)?'Player ID':'Hand, player or table ID';
 $('title').textContent=name==='Tables'?'Tables and tournaments':name==='Hands'?'Hand history':name==='Audit'?'Audit log':name;
 for(const b of $('nav').children)b.setAttribute('aria-pressed',String(b.textContent===name));
 return refresh()
}
$('filter').onsubmit=e=>{e.preventDefault();filter=$('search').value.trim();offset=0;run(refresh)};
$('prev').onclick=()=>{offset=Math.max(0,offset-20);run(refresh)};
$('next').onclick=()=>{offset+=20;run(refresh)};
let loading=false;
async function refresh(auto=false){
 const ticket=++seq;loading=true;
 try{
 if(tab==='Live Health'){
   try{
     const yesterday=new Date(Date.now()-86400000).toISOString().slice(0,10);
     const summary=!auto||dailySummary?.date!==yesterday;
     const r=await api('admin/operations/live'+(summary?'?daily=1':''));
     if(ticket!==seq||role!=='admin')return;
     if(r.yesterday)dailySummary=r.yesterday;
     healthView(r,dailySummary);
   }catch(error){
     if(ticket!==seq)return;
     $('rows').replaceChildren();$('stamp').textContent='Refresh failed · current health unknown';throw error
   }
   return
 }
 if(tab==='Economy'){
   const r=await api('admin/economy');
   if(ticket===seq&&role==='admin')economyView(r);
   return
 }
 if(tab==='Acquisition'){
   const r=await api('admin/acquisition?offset='+offset);
   if(ticket===seq&&role==='admin')acquisitionView(r);
   return
 }
 if(tab==='Analytics'){
   const r=await api('admin/analytics'+analyticsQuery);
   if(ticket!==seq||role!=='admin')return;
   const ops=await api('admin/operations?month='+r.to.slice(0,7)).catch(()=>null);
   if(ticket===seq&&role==='admin')analyticsView(r,ops);
   return
 }
 if(tab==='Launch Review'){const r=await api('admin/launch-review');if(ticket===seq&&role==='admin')launchReview(r);return}
 if(tab==='Launch Controls'){const r=await api('admin/launch');if(ticket===seq&&role==='admin')launchView(r);return}
 if(tab==='Security'){
   const status=await api('admin/mfa');
   if(ticket===seq)security(status);
   return
 }
 if(['Operations','Costs'].includes(tab)){
   const r=await api('admin/operations?month='+month);
   if(ticket!==seq||role!=='admin')return;
   $('rows').replaceChildren();$('stamp').textContent=when(r.checkedAt);
   return operations($('rows'),r)
 }
 const params=new URLSearchParams({limit:'20',offset:String(offset)});
 if(filter)params.set(tab==='Players'?'q':'id',filter);
 const result=await api('admin/'+(tab==='Integrity'?'integrity/review':tab.toLowerCase())+'?'+params);
 if(ticket!==seq)return;
 const out=$('rows');out.replaceChildren();
 const rows=['Ledger','Integrity'].includes(tab)?result.findings:result;
 if(tab==='Ledger'){
   cards(out,{'Verified':result.counts.verified,'Legacy balances matched':result.counts.legacyVerified,'Partial histories':result.counts.partial,'Anomalies':result.counts.anomalies});
   out.append(node('p','Findings from the retained journal. Search a player ID to include verified balances.'));
   grid(out,['Player','Finding','Entries','Transaction'],rows.map(x=>[button(x.playerId,()=>go('Players',x.playerId)),x.status,x.rows,x.transactionId]))
 }
 if(tab==='Cases')grid(out,['Updated','Subject','Kind','State','Assigned staff'],rows.map(x=>[when(x.updated),button(x.subject,()=>caseView(x.id)),x.kind,x.state,x.assignee||'Unassigned']));
 if(tab==='Clubs')grid(out,['Club','Status','Members','Open reports','Created'],rows.map(c=>[button(c.name,()=>clubView(c.id)),c.status,c.members,c.reports,when(c.created)]));
 if(tab==='Integrity'){
   integrityView(out,result);
   $('stamp').textContent=when(result.checked);
 }
 $('prev').disabled=offset===0;$('next').disabled=rows.length<20;
 if(tab!=='Integrity')$('stamp').textContent=(tab==='Tables'?'Live · ':'')+new Date().toLocaleTimeString();
 if(tab==='Tables')grid(out,['Name','Format','Status','Players','Updated'],rows.map(x=>[button(x.name,()=>room(x.id)),x.format,x.status,x.players,when(x.updated)]));
 if(tab==='Players')grid(out,['Player','Player ID','Access','Chat'],rows.map(x=>[button(x.username,()=>person(x.id)),x.id,x.restricted?'Restricted':'Active',x.muted?'Muted':'Open']));
 if(tab==='Hands')grid(out,['Completed','Hand ID','Format','Pot'],rows.map(x=>[button(when(x.completedAt),()=>hand(x)),x.gameId,x.format,x.pot]));
 if(tab==='Audit')grid(out,['Time','Staff','Action','Target','Reason','Outcome'],rows.map(x=>[when(x.created),x.actor,x.action,x.target,x.reason,x.outcome]));
 if(tab==='Tables'&&selection)await room(selection,false)
 }finally{if(ticket===seq)loading=false}
}
function pollHealth(){
 if(role==='admin'&&tab==='Live Health'&&!loading&&!document.hidden)run(()=>refresh(true))
}
setInterval(pollHealth,30000);
document.addEventListener('visibilitychange',pollHealth);
setInterval(()=>{if(role&&tab==='Tables'&&!loading&&!document.hidden)run(refresh)},10000);
async function go(name,id){
 await openTab(name);if(tab!==name)return;
 $('search').value=filter=id;await refresh()
}
function security(status){
 const out=$('rows');out.replaceChildren(node('h2','Two-step sign-in'));$('stamp').textContent='';
 if(status.enabled){out.append(node('p','Authenticator enabled. Sign-in requires your access key and a fresh code.'));return}
 out.append(node('p','Add a time-based authenticator. Keep a secure copy of the setup key. Confirmation signs out all sessions.'));
 const form=node('form',''),key=node('input',''),code=node('input',''),seed=node('p',''),submit=node('button','Start setup');
 key.type='password';key.autocomplete='current-password';key.placeholder='Staff access key';key.required=true;
 code.hidden=true;code.placeholder='Six-digit code';code.pattern='[0-9]{6}';code.autocomplete='one-time-code';
 form.append(key,seed,code,submit);out.append(form);
 form.onsubmit=e=>{e.preventDefault();run(async()=>{
   submit.disabled=true;
   try{
     const r=await api('admin/mfa',{accessKey:key.value,...(code.hidden?{}:{code:code.value})});
     if(r.enabled){reset();$('notice').textContent='Authenticator enabled. Sign in with the next code.';return}
     seed.textContent='Enter this setup key in your authenticator app · '+r.secret;
     code.hidden=false;code.required=true;submit.textContent='Confirm setup';code.focus()
   }finally{submit.disabled=false}
 })}
}
const integrityLabels={
 minimumLossBB:'Minimum loss in big blinds', repeatedFolds:'Large folds against one opponent',
 coordinatedHands:'Coordinated sequences', timingHands:'Timed decisions in separate hands',
 timingSpreadMs:'Timing spread in milliseconds', farmingHands:'Rapid heads-up folds',
 alertScore:'Alert score'
};
function integrityView(out,r){
 const header=node('div','');header.className='row';
 header.append(node('h2','Investigation queue'));
 if(role==='admin')header.append(button('Scan now',async()=>{
   await api('admin/integrity/scan',{});if(tab==='Integrity')await refresh()
 }));
 header.append(button('Thresholds',()=>thresholds(r)));
 out.append(header);
 cards(out,{'Priority alerts':r.alerts,'Players flagged':r.matches,'Hands sampled':r.sampled,'Timed decisions':r.totals.timedDecisions});
 const t=r.totals,m=r.meter;
 if(r.alerts){
   const badge=node('p',r.alerts+' players reached the alert score of '+r.rules.alertScore+'. Review the evidence before opening a case.');
   badge.className='alert';out.append(badge)
 }
 out.append(node('p','Last scan '+when(r.checked)+' · '+t.cash+' cash · '+t.club+' club cash · '+t.tournament+' tournament · '+t.league+' league · '+t.incomplete+' incomplete'));
 out.append(node('p','Checks every 10 minutes when play changes. Scores guide review only. Check each hand and the players’ reports before taking action.'));
 if(r.limited||r.retained<r.matches){
   const warning=node('p','Limited sample · Latest '+r.sampled+' hands within seven days. Showing up to '+r.retained+' ranked players.');
   warning.className='alert';out.append(warning)
 }
 grid(out,['Priority','Player','Signals','Latest evidence'],r.findings.map(f=>[
   (f.alert?'Alert · ':'Review · ')+f.score+'/100',button(f.playerId,()=>investigate(f)),
   f.signals.map(s=>s.kind.replaceAll('-',' ')).join(' · '),when(f.latest)
 ]));
 const info=node('details','');info.append(node('summary','Scan usage and pair history'));
 info.append(node('p',m.reads+' SQLite rows read · '+m.writes+' snapshot write · '+m.newHands+' newly sampled hands. Estimated request and row costs per 1,000 new hands '+(m.estimatedUsdPer1000==null?'unavailable':'$'+m.estimatedUsdPer1000.toFixed(8))+'. Excludes runtime, storage and allowances.'));
 info.append(button('Review cash pairs',async()=>{
   const pairs=await api('admin/integrity?limit=20'+(filter?'&id='+encodeURIComponent(filter):''));
   if(tab!=='Integrity')return;
   const d=panel('Cash pair history');
   d.append(node('p','Top 20 pairs from 1,000 recent hands. Playing together is common and does not raise a risk score.'));
   grid(d,['Pair','Hands','Net BB','Large folds'],pairs.map(x=>[button(x.first+' / '+x.second,()=>reviewPair(x)),x.hands,x.netBB.toFixed(1),x.largeFolds]))
 }));
 out.append(info)
}
function thresholds(r){
 const d=panel('Review thresholds');
 const form=node('form','');
 for(const [k,label] of Object.entries(integrityLabels)){
   const l=node('label',label),v=node('input','');v.name=k;v.type='number';v.step=1;v.required=true;
   v.value=r.rules[k];v.disabled=role!=='admin';l.append(v);form.append(l)
 }
 d.append(form);
 if(role!=='admin')return;
 const note=node('input',''),why=node('label','Reason for change');note.required=true;note.minLength=3;note.maxLength=500;why.append(note);
 form.append(why,node('button','Save and rescan'));
 form.onsubmit=e=>{e.preventDefault();run(async()=>{
   const rules=Object.fromEntries(Object.keys(integrityLabels).map(k=>[k,Number(form.elements.namedItem(k).value)]));
   await api('admin/integrity/policy',{rules,reason:note.value,revision:r.revision});
   if(tab==='Integrity'){d.hidden=true;await refresh()}
 })}
}
function investigate(f){
 const d=panel('Player review · '+f.score+'/100');
 d.append(button(f.playerId,()=>go('Players',f.playerId)));
 for(const s of f.signals){
   d.append(node('h2',s.kind.replaceAll('-',' ')+' · '+s.points+' points'),node('p',s.summary));
   d.append(node('p',s.pool+' '+s.scope));
   if(s.related)d.append(button('Other player '+s.related,()=>go('Players',s.related)));
   const row=node('div','');row.className='row';
   for(const e of s.examples)row.append(button('Replay '+when(e.at),async()=>{
     const hands=await api('admin/hands?id='+e.game);
     if(tab!=='Integrity'||!row.isConnected)return;
     const h=hands.find(item=>item.gameId===e.game);
     if(!h)throw Error('Hand is no longer available.');
     hand(h,()=>investigate(f))
   }));
   d.append(row)
 }
 if(f.otherSignals)d.append(node('p',f.otherSignals+' more matches. One example group per signal is shown.'));
 if(role==='auditor')return;
 const note=node('textarea','');note.placeholder='Evidence and context for staff';note.maxLength=900;
 d.append(note,button('Open private investigation',async()=>{
   if(!note.value.trim())throw Error('Add investigation details.');
   const game=f.signals[0].examples[0].game;
   const message=f.signals.map(s=>[s.kind,s.related,s.examples[0].game].join(' ')).join(' · ')+' · '+note.value;
   const c=await api('admin/cases',{kind:'investigation',subject:'Integrity review',target:f.playerId,game,message});
   if(tab==='Integrity'){await go('Cases',c.id);await caseView(c.id)}
 }))
}
function reviewPair(x){
 const d=panel('Review pair');
 for(const id of [x.first,x.second])d.append(button('Player '+id,()=>go('Players',id)));
 for(const id of x.examples)d.append(button('Hand '+id,()=>go('Hands',id)));
 if(role==='auditor')return;
 const note=node('textarea','');note.placeholder='Evidence and follow-up';note.maxLength=1600;
 d.append(note,button('Open private investigation',async()=>{
   if(!note.value.trim())throw Error('Add investigation details.');
   const r=await api('admin/cases',{kind:'investigation',subject:'Pair review',target:x.first,game:x.examples[0],message:x.second+' · '+x.examples.join(', ')+' · '+note.value});
   await go('Cases',r.id);await caseView(r.id)
 }))
}
async function caseView(id){
 selection=id;const c=await api('admin/cases/'+id);if(tab!=='Cases'||selection!==id)return;
 const d=panel(c.subject);
 d.append(node('p',c.kind+' · '+c.state+' · '+id),button('Player '+c.owner,()=>go('Players',c.owner)));
 if(c.target&&c.target!==c.owner)d.append(button('Reported player',()=>go('Players',c.target)));
 if(c.game)d.append(button('Hand',()=>go('Hands',c.game)));
 if(c.game&&['admin','moderator','auditor'].includes(role)){
   const review=node('div','');
   d.append(button('Review settlement',async()=>{
     const h=(await api('admin/hands?id='+encodeURIComponent(c.game))).find(x=>x.gameId===c.game);
     if(tab!=='Cases'||selection!==id||!['admin','moderator','auditor'].includes(role))return;
     review.replaceChildren();
     if(!h){review.append(node('p','Hand unavailable or expired'));return}
     const paid=h.players.reduce((n,p)=>n+p.paid,0),awards=h.players.reduce((n,p)=>n+p.award,0);
     const pots=(h.pots||[]).reduce((n,p)=>n+p.amount,0);
     review.append(node('p','Recorded commitment · '+(h.dealCommitment||'unavailable')),
       node('p','Reporter dealt in · '+(h.players.some(p=>p.id===c.owner)?'yes':'no')),
       node('p',h.truncated?'Incomplete action log':'Compare the recorded commitment with the player report. A claim alone is not evidence of misconduct.'));
     grid(review,['Paid','Pot','Pot layers','Awarded','Refunded','Totals'],[[paid,h.pot,pots,awards,(h.refunds||[]).reduce((n,p)=>n+p.amount,0),
       paid===h.pot&&pots===paid&&awards===paid?'Balanced':'Check settlement']]);
     review.append(button('Replay hand',()=>hand(h,()=>caseView(id))),button('Review signals',()=>go('Integrity',c.owner)))
   }),review)
 }
 for(const e of c.events){
   d.append(node('small',when(e.created)+' · '+(e.staff||'Player')+' · '+e.state+(e.internal?' · Internal':'')),node('p',e.message))
 }
 const input=node('textarea','');input.maxLength=2000;input.placeholder='Reply, resolution or private note';d.append(input);
 const actions=c.state==='resolved'?['reopen']:['claim','release','note',...(c.kind==='investigation'?[]:['reply']),'resolve'];
 for(const action of actions)d.append(button(action==='note'?'Private note':action,async()=>{
   const message=['claim','release'].includes(action)?undefined:input.value.trim();
   if(!message&&message!==undefined)throw Error('Enter a message.');
   if(message&&action!=='note'&&c.kind!=='investigation'&&!confirm('Send this message to the player?'))return;
   await api('admin/cases/'+id,{action,revision:c.revision,message});await refresh();await caseView(id)
 }))
}
async function clubView(id){
 selection=id;
 const c=await api('admin/clubs/'+id);
 if(selection!==id||tab!=='Clubs')return;
 const d=panel(c.name),u=c.usage;
 d.append(node('p',id),node('p',c.description));
 async function change(action,reportId){
   const reason=window.prompt('Enter a reason to '+action+' '+(reportId?'this report':c.name));
   if(!reason)return;
   if(action==='suspend'&&!window.confirm('Disconnect club members, return cash seats through normal settlement and cancel open registration?'))return;
   const result=await api('admin/clubs/'+id,{action,reason,reportId});
   await refresh();
   if(selection===id&&tab==='Clubs')await clubView(id);
   if(!result.synchronized)throw Error('Status saved. Some rooms will refresh on next activity.')
 }
 cards(d,{'Status':c.status,'Members':c.members.length,'Open rooms':u.openRooms,'Idle cash tables':u.idleTables});
 if(role==='admin'&&c.status!=='archived')d.append(c.status==='active'?button('Suspend club',()=>change('suspend')):button('Restore club',()=>change('restore')));
 d.append(node('h3','Reports'));
 grid(d,['Reported','Reporter','Message','Resolution'],c.reports.map(r=>[when(r.created),r.reporter,r.message,r.resolved?r.resolution:role==='admin'?button('Resolve',()=>change('resolve',r.id)):'Open']));
 d.append(node('h3','Activity and cost'));
 cards(d,{'Hands':count(u.hands),'Table hours':count(u.tableMs/3600000),'Seat hours':count(u.seatMs/3600000),'Sampled requests and writes':money(u.sampledObjectUsd)});
 d.append(node('p','Lifetime estimate at standard Durable Object rates before allowances. Activity hours measure play time. Shared services and compute are excluded.'));
 grid(d,['Rooms created','Inputs','Socket messages','Alarms','State saves'],[[u.createdRooms,u.inputs,u.socketMessages,u.alarms,u.saves]]);
 grid(d,['Open game','Format','Status','Players','Online','Updated'],u.rooms.map(r=>[r.name,r.format,r.status,r.players,r.online,when(r.updated)]));
 d.append(node('h3','League totals'));
 grid(d,['League','Seasons','Games created','Scheduling attempts','Sampled cost'],
   (u.leagues||[]).map(s=>[s.league,s.seasons,s.games,s.attempts,money(s.sampledObjectUsd)]));
 d.append(node('h3','League seasons'),node('p','Latest 25 seasons. Player counts reflect completed events. Costs below are included in club totals.'));
 const seasons=u.seasons||[];
 grid(d,['League','Season','Status','Events finished','Players','Entries','Scheduling issues','Sampled cost'],
   seasons.map(s=>[s.league,s.name,s.status,s.completed,s.participants,s.entries,s.failures,money(s.sampledObjectUsd)]));
 grid(d,['League / season','Start','Status','Entries','Attempts','Last issue','Sampled cost'],
   seasons.flatMap(s=>s.events.map(e=>[s.league+' / '+s.name,when(e.startsAt),e.status,e.registered,e.attempts,e.error||'—',money(e.sampledObjectUsd)])));
 d.append(node('h3','Roster'));
 grid(d,['Player','Role','State','Updated'],[...c.members,...c.requests].map(m=>[button(m.username,()=>go('Players',m.playerId)),m.role,m.state,when(m.updated)]));
 d.append(node('h3','Club history'));
 grid(d,['Time','Actor','Action','Target'],c.history.map(h=>[when(h.created),h.actor,h.action,h.target]))
}
function panel(title,scroll=true){const d=$('detail');d.hidden=false;d.replaceChildren(node('h2',title));if(scroll)d.scrollIntoView({block:'nearest'});return d}
async function room(id,scroll=true){
 selection=id;const t=await api('admin/tables/'+id);if(selection!==id||tab!=='Tables')return;
 const d=panel(t.name,scroll);d.append(node('p',id+' · Round '+t.handNumber));
 if(t.tournament)d.append(node('p',t.tournament.status+' · '+t.tournament.registered+' entrants · '+t.tournament.prizePool+' chips'));
 for(const b of t.tables){
 d.append(node('h2','Table '+b.tableNumber+' · '+(b.phase||'Waiting')+' · Pot '+b.pot));
 grid(d,['Seat','Player','Chips','Bet','Status'],b.players.map(p=>[p.position+1,p.username,p.chips,p.currentBet,p.id===b.activePlayerId?'Acting':p.status]))}
}
function hand(h,back){
 const d=panel('Hand replay');
 if(back)d.append(button('Back to review',back));
 d.append(node('p',h.gameId+' · '+h.format+' · '+when(h.completedAt)));
 d.append(node('p','Table '+h.tableId+' · Dealer '+h.dealerId+' · Blinds '+h.smallBlind+'/'+h.bigBlind));
 grid(d,['Seat','Player','Blind posted'],h.players.map(p=>[p.seat,p.username?p.username+' · '+p.id:p.id,(h.blindPosts||[]).find(b=>b.playerId===p.id)?.amount]));
 if(h.truncated)d.append(node('p','Some actions were not recorded. Final totals come from settlement.'));
 const controls=node('div',''),view=node('div',''),position=node('strong','');controls.className='row';
 const end=h.actions.length+1;
 let step=0;
 const previous=button('Previous step',()=>draw(step-1)),next=button('Next step',()=>draw(step+1));
 controls.append(button('Start',()=>draw(0)),previous,position,next,button('Settlement',()=>draw(end)));
 d.append(controls,view);
 const cards=cs=>cs.map(c=>c.rank+' '+c.suit).join(' • ');
 function draw(to){
  step=Math.max(0,Math.min(end,to));view.replaceChildren();previous.disabled=!step;next.disabled=step===end;
  const a=h.actions[step-1],final=step===end;
  position.textContent=final?'Settlement':a?'Action '+step+' of '+h.actions.length:'Blinds';
  const n=final?5:({flop:3,turn:4,river:5}[a?.phase]||0);
  view.append(node('p','Board · '+(cards(h.communityCards.slice(0,n))||'No community cards')));
  if(step)grid(view,['Street','Player','Action','Added','Turn time'],h.actions.slice(0,step).map(x=>[x.phase,x.playerId,x.action,x.chips,x.automatic?'Automatic':x.decisionMs==null?'—':x.decisionMs+' ms']));
  if(!final)return;
  for(const s of h.showdown)view.append(node('p',s.playerId+' · '+cards(s.cards)));
  view.append(node('h2','Pot · '+h.pot));
  grid(view,['Player','Paid','Award','Net'],h.players.map(p=>[p.id,p.paid,p.award,p.award-p.paid]));
  for(const refund of h.refunds||[])view.append(node('p','Uncalled return · '+refund.playerId+' · '+refund.amount))
 }
 draw(0)
}
async function person(id){
 selection=id;const route='admin/players/'+id;
 const p=await api(route);if(selection!==id||tab!=='Players')return;
 const d=panel(p.username);d.append(node('p',id));
 for(const r of p.restrictions)d.append(node('p',r.type+' · '+r.reason+' · '+(r.expiresAt?when(r.expiresAt):'Permanent')));
 if(p.history?.length)grid(d,['Date','Action','Status','Reason'],p.history.map(r=>[when(r.appliedAt),r.type,r.status==='ACTIVE'&&r.expiresAt&&r.expiresAt<Date.now()?'Expired':r.status,r.reason]));
 if(p.escalation)d.append(node('p','Next escalation · '+p.escalation.type+' for '+p.escalation.seconds/60+' minutes. Requires operator approval.'));
 const options=[];
 if(['moderator','admin'].includes(role))options.push('escalate','mute','unmute','suspend','unsuspend');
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
 if(!confirm('Apply '+(action==='escalate'?p.escalation.type+' for '+p.escalation.seconds/60+' minutes':action)+' '+value.value+' to '+p.username+' ('+id+')? '+body.reason))return;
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
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
