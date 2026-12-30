// Run with an isolated browser and disposable player. Do not log URLs or tokens.
const { chromium } = require('playwright-core');
const { existsSync } = require('node:fs');
const assert = require('node:assert/strict');
async function check(origin) {
  const url = new URL(origin);
  assert(
    url.origin === 'https://primo-poker-server-staging.alabamamike.workers.dev' ||
      url.hostname === '127.0.0.1'
  );
  const username = 'browser' + crypto.randomUUID().slice(0, 9);
  async function create(path, body, token) {
    const res = await fetch(new URL('/api/' + path, url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error('Browser fixture ' + path + ' failed with ' + res.status);
    return (await res.json()).data;
  }
  const { tokens } = await create('auth/register', {
    username,
    password: crypto.randomUUID() + 'Aa1!',
    email: username + '@example.invalid',
  });
  const token = tokens.accessToken;
  const { tableId } = await create(
    'tables',
    {
      name: 'Test spectator',
      gameType: 'texas_holdem',
      gameFormat: 'cash',
      bettingStructure: 'no_limit',
      maxPlayers: 2,
      minBuyIn: 20,
      maxBuyIn: 200,
      smallBlind: 1,
      bigBlind: 2,
    },
    token
  );
  const outsiderName = 'outside'+crypto.randomUUID().slice(0,8);
  const outsider = (await create('auth/register',{username:outsiderName,password:crypto.randomUUID()+'Aa1!',
    email:outsiderName+'@example.invalid'})).tokens.accessToken;
  const {id:clubId}=await create('clubs',{name:'Socket checks'},token);
  const {id:clubEvent}=await create('tournaments',{clubId,name:'Browser test',buyIn:50,maxPlayers:2},token);
  await create('tournaments/'+clubEvent+'/cancel',{},token);
  const executablePath = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(p => existsSync(p));
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    // Load a real same-origin document so the browser applies its normal network policy.
    await page.goto(url.origin + '/api/health');
    assert.equal(new URL(page.url()).origin, url.origin);
    await page.evaluate(
      async ({ token, tableId, clubEvent, outsider }) => {
        const board = await fetch('/api/players/me/challenges', {headers:{Authorization:'Bearer '+token}});
        if(!board.ok || !board.headers.get('cache-control')?.includes('no-store') || (await board.json()).data.stars!==0)
          throw Error('Invalid private challenge response in browser');
        const report = await fetch('/api/players/me/statistics/advanced?days=7', {
          headers: {Authorization: 'Bearer ' + token}
        });
        const data = (await report.json()).data;
        if (!report.ok || !report.headers.get('cache-control')?.includes('no-store') ||
            data.summary.handsPlayed !== 0 || data.summary.vpip !== null || data.trends.length !== 7)
          throw Error('Invalid private statistics in browser');
        for (const suffix of ['replay','equity?decision=0']) {
          const response=await fetch('/api/games/'+crypto.randomUUID()+'/'+suffix, {
            headers:{Authorization:'Bearer '+token}
          });
          if(response.status!==404 || (await response.json()).error.code!=='HAND_NOT_FOUND' ||
              !response.headers.get('cache-control')?.includes('no-store'))
            throw Error('Replay lookup must reject unknown hands privately');
        }
        const base = location.origin.replace(/^http/, 'ws');
        const notifications = base + '/api/notifications/socket?browser=1';
        const table = base + '/?browser=1&tableId=' + tableId + '&token=' + token;
        const protocol = 'primo.notifications.v1';
        const expectRefusal = (address, protocols, code, close) =>
          new Promise((ok, fail) => {
            const timer = setTimeout(() => fail(Error('Timeout for ' + code)), 12000);
            const ws = new WebSocket(address, protocols);
            const frames = [];
            ws.onmessage = e => frames.push(JSON.parse(e.data));
            ws.onclose = e => {
              clearTimeout(timer);
              if (
                e.code !== close ||
                frames.length !== 1 ||
                frames[0].type !== 'error' ||
                frames[0].payload?.code !== code
              )
                fail(
                  Error('Expected ' + code + ', close ' + e.code + ', frame count ' + frames.length)
                );
              else ok();
            };
          });
        await expectRefusal(notifications, [], 'INVALID_PROTOCOL', 4001);
        await expectRefusal(notifications, [protocol, 'bad'], 'AUTH_REQUIRED', 4001);
        const room=(id,t)=>base+'/?browser=1&tableId='+id+'&token='+t;
        await expectRefusal(room(tableId,'invalid'),[],'AUTH_REQUIRED',4001);
        await expectRefusal(room(clubEvent,outsider),[],'TABLE_UNAVAILABLE',4000);
        await expectRefusal(room(crypto.randomUUID(),token),[],'TABLE_UNAVAILABLE',4000);
        await expectRefusal(room(clubEvent,token),[],'TOURNAMENT_CLOSED',4000);
        for (const number of [9, 2])
          await expectRefusal(table + '&table=' + number, [], 'INVALID_TABLE_NUMBER', 4000);
        const live = await Promise.all(
          Array.from(
            { length: 8 },
            () =>
              new Promise((ok, fail) => {
                const ws = new WebSocket(notifications, [protocol, token]);
                const timer = setTimeout(() => fail(Error('Missing initial snapshot')), 10000);
                ws.onmessage = e => {
                  if (JSON.parse(e.data).type === 'notification_sync') {
                    clearTimeout(timer);
                    ok(ws);
                  }
                };
              })
          )
        );
        await expectRefusal(notifications, [protocol, token], 'CONNECTION_LIMIT', 4008);
        for (const ws of live) ws.close();
      },
      { token, tableId, clubEvent, outsider }
    );
    console.log(
      'PASS Chromium readable protocol, token, private room, closed event, ninth connection and invalid board refusals'
    );
  } finally {
    await browser.close();
    await create('clubs/'+clubId+'/archive',{},token);
  }
}
module.exports = check;
if (require.main === module)
  check('https://primo-poker-server-staging.alabamamike.workers.dev').catch(e => {
    console.error(e.message.split('\n')[0]);
    process.exitCode = 1;
  });
