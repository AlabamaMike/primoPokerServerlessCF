import {RankingStore,type Finish as RankedFinish} from './ranking-store';
import {Rankings} from './rankings';
import {failure} from './cases';
import type {Result} from '@primo-poker/persistence';
import {initializeEngagement,permit,daysFor,DAY,monday} from './engagement-store';
import {Matchmaker} from './matchmaking';
import {initAnalytics,saveSeats,seatHealth,activitySlice} from './analytics-store';
import {readLaunch} from '@primo-poker/persistence';
import { rehearsalURL, scratchRequest } from './restore-rehearsal';
import { initializeStatistics, statisticsBatch, expireStatistics } from './player-statistics-store';
import { initializeReview, review } from './integrity';
import {
  LobbyDirectory as Directory,
  type TableSummary,
  type ProgressNotice,
} from '@primo-poker/persistence';
import { count, enqueue, inboxPage, type InboxEnv } from './inbox';

type Session = {
  player: string;
  session: string;
  expires: number;
  window: number;
  messages: number;
};
type Finish = { id: string; finishes: { playerId: string; prize: number; place: number }[] };
const protocol = 'primo.notifications.v1';
const minute = 60000;
export class LobbyDirectory extends Directory {
  private readonly rankings:Rankings;
  protected competitiveHand(r:Result){this.rankings.store.cash(r.time,r.blind,r.players)}
  protected competitiveEvent(e:RankedFinish){this.rankings.store.tournament(e)}
  private readonly matches:Matchmaker;
  constructor(
    state: DurableObjectState,
    private readonly env: InboxEnv & { ENVIRONMENT?: string; PROFILE_DO:DurableObjectNamespace; GAME_TABLES: DurableObjectNamespace }
  ) {
    super(state);
    this.matches=new Matchmaker(this.sql,env,{
      wake:at=>this.wakeLaunch(at),defer:p=>this.defer(p),
      refresh:player=>this.push(player,false,undefined,{type:'matchmaking_changed',kind:'refresh'}),
      notice:async(player,kind,room,details)=>{
        const event=crypto.randomUUID();
        const saved=await this.env.DB.prepare(`INSERT OR IGNORE INTO player_inbox(player,kind,event,ref,detail,created)
          SELECT ?,?,?,?,?,? WHERE coalesce((SELECT json_extract(settings,'$.tables') FROM inbox_settings WHERE player=?),1)`)
          .bind(player,kind,event,room,JSON.stringify(details),Date.now(),player).run();
        // A silent invalidation keeps opted-out clients in sync without alerts.
        await this.push(player,false,undefined,{type:'matchmaking_changed',kind:saved.meta.changes?kind:'refresh'})
      }
    });
    this.rankings=new Rankings(new RankingStore(this.sql),env,state.storage);
    initializeEngagement(this.sql);
    initializeReview(this.sql);
    try{ initAnalytics(this.sql) }catch{ console.warn('Seat history unavailable') }
    this.sql.exec('CREATE TABLE IF NOT EXISTS launch_queue(room TEXT PRIMARY KEY,revision INTEGER)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS launch_clock(id INTEGER PRIMARY KEY,edge INTEGER)')
    initializeStatistics(this.sql);
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS quiet_delivery(player TEXT PRIMARY KEY, due INTEGER NOT NULL)'
    );
    this.sql.exec('CREATE INDEX IF NOT EXISTS quiet_deadline ON quiet_delivery(due)');
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS seat_watch(room TEXT, player TEXT, until_ms INTEGER, PRIMARY KEY(room,player))'
    );
  }
  private defer(work: Promise<unknown>) {
    this.state.waitUntil(work.catch(() => count(this.env.DB, 'push_failed')));
  }
  private sockets(player?: string) {
    return this.state.getWebSockets(player).filter(s => s.readyState === 1);
  }
  private atTable(player: string) {
    return !!this.sql.exec('SELECT 1 FROM online WHERE player=? LIMIT 1', player).toArray().length;
  }
  private owner(socket: WebSocket): Session {
    return socket.deserializeAttachment();
  }
  private endSession(ws: WebSocket, expired: boolean) {
    const code = expired ? 'TOKEN_EXPIRED' : 'SESSION_REVOKED';
    ws.send(
      JSON.stringify({
        type: 'error',
        payload: { code, error: expired ? 'Refresh access token' : 'Sign in again' },
      })
    );
    ws.close(4003, expired ? 'Token expired' : 'Session revoked');
  }
  private async active(socket: WebSocket) {
    const { player, session, expires } = this.owner(socket);
    if (
      Date.now() < expires &&
      (await this.env.DB.prepare(
        `SELECT 1 FROM sessions WHERE id=? AND player_id=? AND expires_at>datetime('now')
    AND NOT EXISTS(SELECT 1 FROM account_restrictions WHERE player_id=? AND type='BAN' AND status='ACTIVE' AND (expires_at IS NULL OR expires_at>?))`
      )
        .bind(session, player, player, Date.now())
        .first())
    )
      return true;
    this.endSession(socket, expires <= Date.now());
    return false;
  }
  // A single persisted deadline per account survives hibernation. The regular
  // session alarm is also a safety net if a time preference changes mid-flight.
  private async scheduleQuiet() {
    const next = this.sql
      .exec<{ due: number }>('SELECT due FROM quiet_delivery ORDER BY due LIMIT 1')
      .toArray()[0];
    if (!next) return;
    const alarm = await this.state.storage.getAlarm();
    if (!alarm || next.due < alarm) await this.state.storage.setAlarm(next.due);
  }
  private async push(
    player: string,
    force = false,
    only?: WebSocket,
    change?: Record<string, unknown>
  ) {
    const sockets = only ? [only] : this.sockets(player);
    if (!sockets.length) return;
    const settings = force
      ? null
      : await this.env.DB.prepare('SELECT quiet_until FROM inbox_settings WHERE player=?')
          .bind(player)
          .first<{ quiet_until: number }>();
    const quiet = settings && settings.quiet_until > Date.now();
    if (quiet) {
      this.sql.exec(
        `INSERT INTO quiet_delivery VALUES(?,?) ON CONFLICT(player)
        DO UPDATE SET due=excluded.due WHERE due<>excluded.due`,
        player,
        settings.quiet_until
      );
      await this.scheduleQuiet();
      await count(this.env.DB, 'quiet');
      if (!change) return;
    }
    const page = await inboxPage(this.env.DB, player, quiet ? 1 : 20);
    // Invalidate cached controls without exposing held items or private details.
    const notice = change ? JSON.stringify({ ...change, unread: page.unread, silent: true }) : null;
    const snapshot = quiet ? null : JSON.stringify({ type: 'notification_sync', ...page });
    let sent = 0;
    for (const ws of sockets) {
      if (ws.readyState !== 1 || !(await this.active(ws)) || ws.readyState !== 1) continue;
      if (notice) {
        ws.send(notice);
        sent++;
      }
      if (snapshot) {
        ws.send(snapshot);
        sent++;
      }
    }
    if (!force && !quiet) {
      if (change?.type === 'preferences_changed')
        this.sql.exec('DELETE FROM quiet_delivery WHERE player=?', player);
      else
        this.sql.exec('DELETE FROM quiet_delivery WHERE player=? AND due<=?', player, Date.now());
    }
    await count(this.env.DB, 'frames', sent);
  }
  private async presence(player: string, online: boolean) {
    if (!this.sockets().some(ws => this.owner(ws).player !== player)) return;
    const { results } = await this.env.DB.prepare(
      `SELECT f.friend FROM (
   SELECT CASE WHEN sender_id=?1 THEN receiver_id ELSE sender_id END friend FROM friend_relationships
   WHERE (sender_id=?1 OR receiver_id=?1) AND status='accepted') f
   LEFT JOIN inbox_settings s ON s.player=f.friend
   WHERE coalesce(json_extract(s.settings,'$.presence'),1) AND coalesce(s.quiet_until,0)<=?2
   AND NOT EXISTS (SELECT 1 FROM block_list WHERE (blocked_id=f.friend AND blocker_id=?1) OR (blocked_id=?1 AND blocker_id=f.friend))`
    )
      .bind(player, Date.now())
      .all<{ friend: string }>();
    let sent = 0;
    const frame = JSON.stringify({ type: 'friend_presence', playerId: player, online });
    for (const { friend } of results)
      for (const ws of this.sockets(friend)) {
        if (await this.active(ws)) {
          ws.send(frame);
          sent++;
        }
      }
    await count(this.env.DB, 'presence_frames', sent);
  }
  protected presenceChange(player: string, online: boolean) {
    if (!this.sockets(player).length) this.defer(this.presence(player, online));
  }
  protected matchListing(row:TableSummary){this.matches.onListing(row)}
  protected matchCounts(){return this.matches.counts()}
  protected seatsOpen(room: string, revision: number) {
    const watchers = this.sql
      .exec<{
        player: string;
        until_ms: number;
      }>('DELETE FROM seat_watch WHERE room=? RETURNING player,until_ms', room)
      .toArray();
    for (const { player, until_ms } of watchers)
      if (until_ms > Date.now())
        this.defer(this.deliver(player, 'seat_available', room + ':' + revision, room));
  }
  protected progressionChanged(notices: ProgressNotice[]) {
    // Persist only actual unlocks or level changes. A multi-table finish is
    // a single D1 insert, independent of the wallet and game transactions.
    this.defer(
      (async () => {
        const rows = notices.map(({ player, ...detail }) => ({ player, detail }));
        const inserted = await this.env.DB.prepare(
          `INSERT OR IGNORE INTO player_inbox(player,kind,event,detail,created)
       SELECT p.id,'progression','xp:'||json_extract(j.value,'$.detail.xp'),json_extract(j.value,'$.detail'),?
       FROM json_each(?) j JOIN players p ON p.id=json_extract(j.value,'$.player')
       LEFT JOIN inbox_settings s ON s.player=p.id WHERE coalesce(json_extract(s.settings,'$.progression'),1)
       RETURNING player`
        )
          .bind(Date.now(), JSON.stringify(rows))
          .all<{ player: string }>();
        for (const player of new Set(inserted.results.map(r => r.player))) await this.push(player);
      })()
    );
  }
  protected tournamentFinished(event: Finish) {
    this.defer(
      (async () => {
        for (const { playerId, place, prize } of event.finishes)
          await this.deliver(playerId, 'tournament_result', event.id, event.id, { place, prize });
      })()
    );
  }
  private async deliver(
    player: string,
    kind: 'seat_available' | 'tournament_result',
    event: string,
    ref: string,
    detail?: { place: number; prize: number }
  ) {
    if (await enqueue(this.env.DB, player, kind, event, ref, detail)) await this.push(player);
  }
  private async connect(req: Request) {
    const player = req.headers.get('X-Player-ID')!,
      session = req.headers.get('X-Session-ID')!,
      expires = Number(req.headers.get('X-Expires'));
    if (!player || !session || !expires || expires <= Date.now())
      return new Response(null, { status: 401 });
    const sockets = this.sockets(player);
    if (sockets.length >= 8) return new Response(null, { status: 429 });
    const pair = new WebSocketPair(),
      ws = pair[1];
    this.state.acceptWebSocket(ws, [player]);
    ws.serializeAttachment({ player, session, expires, window: 0, messages: 0 });
    if (!sockets.length && !this.atTable(player)) this.defer(this.presence(player, true));
    this.defer(count(this.env.DB, 'connections'));
    this.defer(this.push(player, true, ws));
    if (!(await this.state.storage.getAlarm()))
      await this.wakeLaunch(Date.now() + minute);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: { 'Sec-WebSocket-Protocol': protocol },
    });
  }
  // Persist work before fanout. A hibernation or failed table call must not
  // lose the close or reopen edge, even with no notification sockets online.
  private async wakeLaunch(at:number){
    const current=await this.state.storage.getAlarm()
    if(!current||current>at)await this.state.storage.setAlarm(at)
  }
  private async announceLaunch(){
    const {status}=await readLaunch(this.env.DB)
    const m=status.maintenance
    const edge=m?(m.active?m.end:m.start):null
    const rooms=this.sql.exec<{id:string}>(`SELECT id FROM staff_rooms
      WHERE json_extract(summary,'$.players')>0 OR json_extract(summary,'$.sockets')>0
      OR json_extract(summary,'$.status')='registering'
      ORDER BY json_extract(summary,'$.sockets') DESC, updated DESC`).toArray()
    this.state.storage.transactionSync(()=>{
      this.sql.exec('DELETE FROM launch_queue')
      for(const {id} of rooms)this.sql.exec('INSERT INTO launch_queue VALUES(?,?)',id,status.revision)
      this.sql.exec('INSERT OR REPLACE INTO launch_clock VALUES(1,?)',edge)
    })
    const frame=JSON.stringify({type:'service_status',payload:status})
    for(const ws of this.sockets()){
      try{ws.send(frame)}catch{/* Already disconnected. */}
    }
    if(rooms.length)await this.wakeLaunch(Date.now()+1)
    if(edge)await this.wakeLaunch(edge)
  }
  private async serviceLaunch(){
    const edge=this.sql.exec<{edge:number}>('SELECT edge FROM launch_clock').toArray()[0]?.edge
    if(edge && edge<=Date.now())await this.announceLaunch()
    else if(edge)await this.wakeLaunch(edge)
    const batch=this.sql.exec<{room:string;revision:number}>('SELECT room,revision FROM launch_queue LIMIT 25').toArray()
    if(!batch.length)return
    await this.wakeLaunch(Date.now()+5000)
    const ns=this.env.GAME_TABLES
    await Promise.allSettled(batch.map(async({room,revision})=>{
      const res=await ns.get(ns.idFromName(room)).fetch('https://internal/staff/launch',{method:'POST'})
      if(res.ok||res.status===404)this.sql.exec('DELETE FROM launch_queue WHERE room=? AND revision=?',room,revision)
    }))
    if(batch.length===25)await this.wakeLaunch(Date.now()+200)
  }
  async alarm() {
    await this.serviceLaunch();
    await this.matches.alarm().catch(()=>this.wakeLaunch(Date.now()+15000));
    const all = this.sockets();
    if (!all.length) {
      this.sql.exec('DELETE FROM quiet_delivery');
      return;
    }
    await this.wakeLaunch(Date.now() + minute);
    const due = this.sql
      .exec<{
        player: string;
        due: number;
      }>('SELECT player,due FROM quiet_delivery WHERE due<=? ORDER BY due LIMIT 50', Date.now())
      .toArray();
    for (const row of due) {
      if (!this.sockets(row.player).length)
        this.sql.exec('DELETE FROM quiet_delivery WHERE player=? AND due=?', row.player, row.due);
      else await this.push(row.player);
    }
    await this.scheduleQuiet();
    // Check idle sessions in batches so an idle tab does not incur its own
    // database round trip every minute. Delivery also validates each session.
    for (let i = 0; i < all.length; i += 100) {
      const group = all.slice(i, i + 100),
        now = Date.now();
      const ids = [...new Set(group.map(ws => this.owner(ws).session))];
      const result = await this.env.DB.prepare(
        `SELECT id FROM sessions s WHERE id IN (SELECT value FROM json_each(?))
       AND expires_at>datetime('now') AND NOT EXISTS(SELECT 1 FROM account_restrictions WHERE player_id=s.player_id
       AND type='BAN' AND status='ACTIVE' AND (expires_at IS NULL OR expires_at>?))`
      )
        .bind(JSON.stringify(ids), now)
        .all<{ id: string }>();
      const valid = new Set(result.results.map(r => r.id));
      for (const ws of group) {
        const a = this.owner(ws);
        if (ws.readyState === 1 && (a.expires <= now || !valid.has(a.session)))
          this.endSession(ws, valid.has(a.session) && a.expires <= now);
      }
    }
  }
  async webSocketMessage(ws: WebSocket, body: string | ArrayBuffer) {
    if (body !== 'sync') {
      ws.close(1008, 'Expected sync');
      return;
    }
    const a = this.owner(ws),
      window = Math.floor(Date.now() / minute);
    a.messages = a.window === window ? a.messages + 1 : 1;
    if (a.messages > 10) {
      ws.close(1008, 'Sync limit');
      return;
    }
    ws.serializeAttachment({ ...a, window });
    this.defer(count(this.env.DB, 'sync_requests'));
    await this.push(a.player, true, ws);
  }
  webSocketClose(ws: WebSocket) {
    const { player } = this.owner(ws);
    ws.close(1000, 'Closed');
    if (!this.sockets(player).some(s => s !== ws) && !this.atTable(player))
      this.defer(this.presence(player, false));
  }
  webSocketError(ws: WebSocket) {
    this.webSocketClose(ws);
  }
  protected seatMetrics(room:string,counters:{hour:number}){saveSeats(this.sql,room,counters)}
  async fetch(req: Request): Promise<Response> {
    if (req.url === rehearsalURL)
      return scratchRequest(req, this.state, this.env.ENVIRONMENT, this.env.LOBBY_COORDINATOR, 'directory');
    const path = new URL(req.url).pathname;
    if(path==='/rankings/close' && req.method==='POST'){
      await this.rankings.hourly(Date.now());
      return new Response(null,{status:204});
    }
    if(path==='/rankings' && req.method==='POST'){
      const input=await req.json<Parameters<Rankings['read']>[0]>();
      const now=Date.now();
      if(!permit(this.sql,'ranking:'+input.player,now))
        return failure(429,'Slow down','RATE_LIMIT_EXCEEDED',undefined,Math.ceil((60000-now%60000)/1000));
      return this.rankings.read(input,now);
    }
    if(path==='/engagement'&&req.method==='POST'){
      const {players,now,scheduled}=await req.json<{players:string[];now:number;scheduled:boolean}>();
      const day=Math.floor(now/DAY), week=monday(day);
      if(!players.length||players.length>(scheduled?25:1))return new Response(null,{status:400});
      if(!scheduled&&!permit(this.sql,players[0]!,now))return new Response(null,{status:429});
      return Response.json(players.map(id=>daysFor(this.sql,id,
        scheduled?week-7:day-27,scheduled?week*DAY:now+1)));
    }
    if(path==='/matches/admit'&&req.method==='POST')
      return this.matches.admit(await req.json<Parameters<Matchmaker['admit']>[0]>());
    if(path==='/matches/player'&&req.method==='POST'){
      const {player,action,body}=await req.json<{player:string;action:string;body:Parameters<Matchmaker['request']>[2]}>();
      return this.matches.request(player,action,body);
    }
    if(path==='/staff/analytics' && req.method==='POST'){
      const {start,end,detail}=await req.json<{start:number;end:number;detail:boolean}>();
      try{return Response.json(activitySlice(this.sql,start,end,detail))}catch(e){if(e instanceof RangeError)return new Response(null,{status:413});throw e}
    }
    if(path==='/staff/seat-health' && req.method==='POST')
      return Response.json(seatHealth(this.sql,Math.floor(Date.now()/3600000)));
    if (path === '/sessions/revoked' && req.method === 'POST') {
      const { player, sessions } = await req.json<{player:string; sessions:string[]}>();
      const revoked = new Set(sessions);
      for (const ws of this.sockets(player)) {
        if (revoked.has(this.owner(ws).session)) this.endSession(ws, false);
      }
      const rooms = this.sql.exec<{room:string}>('SELECT room FROM online WHERE player=?',player).toArray();
      const ns = this.env.GAME_TABLES;
      // Avoid waiting for any table that is publishing to this directory.
      this.defer(Promise.all(rooms.map(async ({room}) => {
        const result = await ns.get(ns.idFromName(room)).fetch('https://internal/staff/sessions', {
          method:'POST',body:JSON.stringify({player,sessions}),
        });
        if(!result.ok)throw Error('Table session delivery failed');
      })));
      return new Response(null,{status:204});
    }
    if(path==='/launch' && req.method==='POST'){
      await this.announceLaunch()
      return Response.json({ok:true})
    }
    if (path === '/player-statistics' && req.method === 'POST') {
      const q = await req.json<Parameters<typeof statisticsBatch>[1]>();
      const report = this.state.storage.transactionSync(() => statisticsBatch(this.sql,q));
      return report ? Response.json(report) : new Response(null, {status: 202});
    }
    if (path === '/staff/integrity' && req.method === 'POST') {
      const input = await req.json<Parameters<typeof review>[1]>();
      if (input.mode === 'scheduled') expireStatistics(this.sql, Date.now());
      return this.state.storage.transactionSync(() => review(this.sql, input));
    }
    if (path === '/club') {
      // Only the authenticated player and staff services supply the roster.
      const { id, players } = await req.json<{ id: string; players: string[] }>();
      const roster = JSON.stringify(players);
      const live = new Set(
        this.sql
          .exec<{ player: string }>(
            'SELECT DISTINCT player FROM online WHERE player IN (SELECT value FROM json_each(?))',
            roster
          )
          .toArray()
          .map(r => r.player)
      );
      const online = players.filter(p => live.has(p) || this.sockets(p).length);
      const tournaments = this.sql
        .exec<{ data: string }>(
          `SELECT data FROM events WHERE json_extract(data,'$.clubId')=?
        ORDER BY status IN ('registering','running','settling') DESC,created DESC LIMIT 50`,
          id
        )
        .toArray()
        .map(row => JSON.parse(row.data));
      const leaderboard = this.sql
        .exec(
          `WITH prizes AS (
        SELECT f.player,count(*) played,sum(f.prize) prizes,sum(f.player=json_extract(e.data,'$.winnerId')) won,
          sum(f.prize-json_extract(e.data,'$.buyIn')) net
        FROM events e JOIN finishes f ON e.id=f.event WHERE json_extract(e.data,'$.clubId')=? GROUP BY f.player
      ) SELECT m.value playerId,coalesce(c.hands,0) handsPlayed,coalesce(c.wins,0) handsWon,
        coalesce(c.net,0) cashNet,coalesce(p.played,0) tournamentsPlayed,coalesce(p.won,0) tournamentsWon,
        coalesce(p.prizes,0) tournamentPrizes,coalesce(p.net,0) tournamentNet,
        coalesce(p.net,0)+coalesce(c.net,0) netChips FROM json_each(?) m
        LEFT JOIN club_scores c ON c.club=? AND c.player=m.value LEFT JOIN prizes p ON p.player=m.value
        ORDER BY netChips DESC,handsPlayed DESC,playerId`,
          id,
          roster,
          id
        )
        .toArray();
      const usage = this.sql
        .exec('SELECT hands,tableMs,seatMs FROM club_play WHERE club=?', id)
        .toArray()[0] ?? { hands: 0, tableMs: 0, seatMs: 0 };
      return Response.json({ online, leaderboard, tournaments, usage });
    }
    if (path === '/inbox/socket') return this.connect(req);
    if (path === '/inbox/push') {
      const { players, force, change } = await req.json<{
        players: string[] | null;
        force: boolean;
        change?: Record<string, unknown>;
      }>();
      const targets = new Set(players ?? this.sockets().map(s => this.owner(s).player));
      this.defer(
        (async () => {
          for (const player of targets)
            await this.push(player, force, undefined, change).catch(() =>
              count(this.env.DB, 'push_failed')
            );
        })()
      );
      return new Response(null, { status: 204 });
    }
    if (path === '/presence') {
      const online = await (await super.fetch(req)).json<string[]>();
      return Response.json([
        ...new Set([...online, ...this.sockets().map(s => this.owner(s).player)]),
      ]);
    }
    if (path === '/inbox/watches') {
      const { player } = await req.json<{ player: string }>();
      const now = Date.now();
      const watches = this.sql
        .exec(
          `SELECT w.room tableId,w.until_ms expiresAt FROM seat_watch w
        JOIN listings l ON l.id=w.room WHERE w.player=? AND w.until_ms>? AND l.activity>?
        ORDER BY w.until_ms,w.room`,
          player,
          now,
          now - 86400000
        )
        .toArray();
      return Response.json({ watches });
    }
    if (path === '/inbox/table') {
      const { player, table, enabled } = await req.json<{
        player: string;
        table: string;
        enabled?: boolean;
      }>();
      const now = Date.now();
      if (enabled === false) {
        this.sql.exec('DELETE FROM seat_watch WHERE player=? AND room=?', player, table);
        return Response.json({ watching: false });
      }
      const row = this.sql
        .exec<{
          summary: string;
        }>('SELECT summary FROM listings WHERE id=? AND activity>?', table, now - 86400000)
        .toArray()[0];
      if (!row) return new Response(null, { status: 404 });
      const t: TableSummary = JSON.parse(row.summary);
      if (enabled) {
        if (t.playerCount < t.maxPlayers)
          return Response.json({ watching: false, available: true });
        this.sql.exec('DELETE FROM seat_watch WHERE until_ms<=?', now);
        if (
          this.sql
            .exec(
              'SELECT 1 FROM seat_watch WHERE player=? AND room<>? LIMIT 1 OFFSET 19',
              player,
              table
            )
            .toArray().length
        )
          return new Response(null, { status: 409 });
        this.sql.exec(
          'INSERT OR REPLACE INTO seat_watch VALUES(?,?,?)',
          table,
          player,
          now + 86400000
        );
      }
      return Response.json({ watching: !!enabled });
    }
    return super.fetch(req);
  }
}
