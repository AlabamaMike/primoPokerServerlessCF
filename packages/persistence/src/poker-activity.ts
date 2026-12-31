import { credit, type ProgressNotice } from './progression'
import type { Result } from './lobby-directory'
import type { tournamentView } from './sit-and-go'

type EventInfo = ReturnType<typeof tournamentView>
const day = 86400000
const retention = 90 * day

// These tables share the lobby's transaction with its per-room hand watermark.
// Public hands never include private cards. Encrypted seat envelopes are
// separate and expire with the hand, including on a cascade delete.
export function initializeActivity(sql: SqlStorage) {
  sql.exec('CREATE TABLE IF NOT EXISTS replay_limits(player TEXT PRIMARY KEY, hits TEXT, expires INTEGER)')
  sql.exec('CREATE INDEX IF NOT EXISTS replay_expiry ON replay_limits(expires)')
  sql.exec(`CREATE TABLE IF NOT EXISTS club_scores(
    club TEXT, player TEXT, hands INTEGER, wins INTEGER, net INTEGER, PRIMARY KEY(club,player))`)
  sql.exec(`CREATE TABLE IF NOT EXISTS club_play(
    club TEXT PRIMARY KEY, hands INTEGER, tableMs INTEGER, seatMs INTEGER)`)
  sql.exec('CREATE TABLE IF NOT EXISTS ops_hands(day INTEGER,format TEXT,hands INTEGER,tableMs INTEGER,seatMs INTEGER,PRIMARY KEY(day,format))')
  sql.exec('CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, status TEXT, created INTEGER, updated INTEGER, revision INTEGER, data TEXT)')
  sql.exec("CREATE INDEX IF NOT EXISTS club_events ON events(json_extract(data,'$.clubId'),created DESC)")
  sql.exec('CREATE INDEX IF NOT EXISTS events_created ON events(created DESC)')
  sql.exec('CREATE TABLE IF NOT EXISTS hands (game TEXT PRIMARY KEY, played INTEGER, data TEXT)')
  sql.exec('CREATE TABLE IF NOT EXISTS private_replay(game TEXT PRIMARY KEY REFERENCES hands(game) ON DELETE CASCADE, envelopes TEXT)')
  sql.exec('CREATE INDEX IF NOT EXISTS hands_played ON hands(played)')
  sql.exec('CREATE TABLE IF NOT EXISTS dealt (player TEXT, game TEXT, played INTEGER, PRIMARY KEY(player,game))')
  sql.exec('CREATE INDEX IF NOT EXISTS recent_deals ON dealt(player,played DESC,game DESC)')
  sql.exec('CREATE INDEX IF NOT EXISTS expired_deals ON dealt(played)')
  sql.exec(`CREATE TABLE IF NOT EXISTS breakdown (
    player TEXT, day INTEGER, format TEXT, hands INTEGER, wins INTEGER, paid INTEGER, net INTEGER,
    bb REAL, played INTEGER, voluntary INTEGER, raises INTEGER, showdowns INTEGER, showdownWins INTEGER,
    PRIMARY KEY(player,day,format))`)
  sql.exec('CREATE INDEX IF NOT EXISTS breakdown_month ON breakdown(day,player)')
  sql.exec(`CREATE TABLE IF NOT EXISTS finishes (
    event TEXT, player TEXT, day INTEGER, prize INTEGER, PRIMARY KEY(event,player))`)
}

export function publishEvent(sql: SqlStorage, event: EventInfo, notices:ProgressNotice[] = []) {
  const changed = sql.exec(`INSERT INTO events VALUES (?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated=excluded.updated,
    revision=excluded.revision,data=excluded.data WHERE excluded.revision>events.revision
    RETURNING id`, event.id, event.status, event.createdAt, event.updatedAt, event.revision, JSON.stringify(event)).toArray()
  if (!changed.length || event.status !== 'completed' || !event.finishedAt) return
  for (const id of event.entrants) {
    // A newer revision may republish an already settled tournament.
    if(sql.exec('SELECT 1 FROM finishes WHERE event=? AND player=?',event.id,id).toArray().length)continue
    const won=Number(id===event.winnerId)
    const prize=event.finishes?.find(f=>f.playerId===id)?.prize??(won?event.prizePool:0)
    credit(sql,id,event.finishedAt,{tournamentsPlayed:1,tournamentsWon:won,tournamentsPaid:Number(prize>0),
      leagueEvents:Number(!!event.seasonId),leagueWins:event.seasonId?won:0},notices)
    sql.exec('INSERT INTO finishes VALUES (?,?,?,?)', event.id,id,Math.floor(event.finishedAt/day),prize)
  }
}

export function recordDetail(sql: SqlStorage, room: string, r: Result) {
  const d = r.detail
  if (!d) return
  const ms = d.durationMs ?? 0
  sql.exec(`INSERT INTO ops_hands VALUES(?,?,1,?,?)
    ON CONFLICT(day,format) DO UPDATE SET hands=hands+1,tableMs=tableMs+excluded.tableMs,
    seatMs=seatMs+excluded.seatMs`,Math.floor(r.time/day),d.format,ms,ms*r.players.length)
  if(d.clubId)sql.exec(`INSERT INTO club_play VALUES(?,1,?,?)
    ON CONFLICT(club) DO UPDATE SET hands=hands+1,tableMs=tableMs+excluded.tableMs,seatMs=seatMs+excluded.seatMs`,d.clubId,ms,ms*r.players.length)
  const data = { ...d, tableId: room, handNumber: r.hand, completedAt: r.time,
    bigBlind: r.blind, players: r.players, pot: r.players.reduce((n, p) => n + p.award, 0) }
  sql.exec('INSERT INTO hands VALUES (?,?,?)', d.gameId, r.time, JSON.stringify(data))
  if (r.sealed) sql.exec('INSERT INTO private_replay VALUES (?,?)',d.gameId,JSON.stringify(r.sealed))
  for (const {id, paid, award} of r.players) {
    sql.exec('INSERT INTO dealt VALUES (?,?,?)', id, d.gameId, r.time)
    if(d.clubId && d.format==='cash')sql.exec(`INSERT INTO club_scores VALUES(?,?,1,?,?)
      ON CONFLICT(club,player) DO UPDATE SET hands=hands+1,wins=wins+excluded.wins,net=net+excluded.net`,
      d.clubId,id,Number(award>0),award-paid)
    if(d.clubId||d.communityId)continue
    const pre = d.actions.filter(a => a.playerId === id && a.phase === 'pre_flop')
    const shown = d.showdown.some(p => p.playerId === id)
    sql.exec(`INSERT INTO breakdown VALUES (?,?,?,1,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(player,day,format) DO UPDATE SET hands=hands+1,wins=wins+excluded.wins,
      paid=paid+excluded.paid,net=net+excluded.net,bb=bb+excluded.bb,played=max(played,excluded.played),
      voluntary=voluntary+excluded.voluntary,raises=raises+excluded.raises,
      showdowns=showdowns+excluded.showdowns,showdownWins=showdownWins+excluded.showdownWins`,
      id, Math.floor(r.time / day), d.format, Number(award > 0), paid, award-paid,
      (award-paid)/r.blind, r.time, Number(pre.some(a => a.chips > 0)),
      Number(pre.some(a => a.raised)), Number(shown), Number(shown && award > 0))
  }
  const cutoff = Date.now() - retention
  // Skip both write statements when the indexed oldest hand is still current.
  if (sql.exec('SELECT 1 FROM hands WHERE played < ? LIMIT 1',cutoff).toArray().length){
    sql.exec('DELETE FROM dealt WHERE played < ?', cutoff)
    sql.exec('DELETE FROM hands WHERE played < ?', cutoff)
  }
}

export function readScores(sql: SqlStorage, start: number, end: number, player: string | null, filter: string) {
  const format = filter === 'sit_n_go' ? 'tournament' : filter
  return sql.exec(`WITH base AS (
      SELECT * FROM scores WHERE ? != 'tournament'
      UNION ALL SELECT player, day, hands, wins, paid, net, bb, played
        FROM breakdown WHERE format='tournament' AND ? != 'cash'
    ), totals AS (
      SELECT player, sum(hands) handsPlayed, sum(wins) handsWon, sum(net) winnings,
        round(100.0*sum(bb)/sum(hands),2) winRate,
        coalesce(round(100.0*sum(net)/nullif(sum(paid),0),2),0) roi,max(played) lastActiveAt
      FROM base WHERE day BETWEEN ? AND ? AND (? IS NULL OR player=?) GROUP BY player
    ), detail AS (
      SELECT player,sum(hands) trackedHands,round(100.0*sum(voluntary)/sum(hands),2) vpip,
        round(100.0*sum(raises)/sum(hands),2) pfr,sum(showdowns) showdowns,sum(showdownWins) showdownWins
      FROM breakdown WHERE day BETWEEN ? AND ? AND (?='all' OR format=?) GROUP BY player
    ), tournaments AS (
      SELECT player,count(*) tournamentsPlayed,sum(player=json_extract(events.data,'$.winnerId')) tournamentsWon,sum(prize) tournamentPrizes
      FROM finishes JOIN events ON events.id=finishes.event WHERE json_extract(events.data,'$.clubId') IS NULL AND json_extract(events.data,'$.communityId') IS NULL AND day BETWEEN ? AND ? AND ? != 'cash' GROUP BY player
    )
    SELECT player playerId,handsPlayed,handsWon,winnings,winRate,roi,lastActiveAt,
      coalesce(trackedHands,0) trackedHands,coalesce(vpip,0) vpip,coalesce(pfr,0) pfr,
      coalesce(showdowns,0) showdowns,coalesce(showdownWins,0) showdownWins,
      coalesce(tournamentsPlayed,0) tournamentsPlayed,coalesce(tournamentsWon,0) tournamentsWon,
      coalesce(tournamentPrizes,0) tournamentPrizes
    FROM totals LEFT JOIN detail USING(player) LEFT JOIN tournaments USING(player)`,
    format,format,start,end,player,player,start,end,format,format,start,end,format).toArray()
}

// Statistics use a separate key prefix in the same lobby as replay. Keep the read, check and write
// synchronous so concurrent requests on different Workers share one budget.
export function checkReadLimit(sql: SqlStorage, player: string, now: number) {
  const windowMs = 60000
  const limit = 30
  const row = sql.exec<{hits:string}>('SELECT hits FROM replay_limits WHERE player=?',player).toArray()[0]
  const hits = row ? (JSON.parse(row.hits) as number[]).filter(at => at > now-windowMs) : []
  if (hits.length >= limit) {
    const reset = hits[0]! + windowMs
    const retryAfter = Math.ceil((reset-now)/1000)
    return Response.json({ success:false, error:{
      code:'RATE_LIMIT_EXCEEDED', message:'Too many requests. Please try again later.', retryAfter
    }}, { status:429, headers:{
      'Retry-After':String(retryAfter), 'X-RateLimit-Limit':String(limit),
      'X-RateLimit-Remaining':'0', 'X-RateLimit-Reset':new Date(reset).toISOString(),
    }})
  }
  if (!hits.length) {
    sql.exec('DELETE FROM replay_limits WHERE player IN (SELECT player FROM replay_limits WHERE expires<=? LIMIT 32)',now)
  }
  hits.push(now)
  sql.exec(`INSERT INTO replay_limits VALUES(?,?,?) ON CONFLICT(player)
    DO UPDATE SET hits=excluded.hits,expires=excluded.expires`,player,JSON.stringify(hits),now+windowMs)
  return undefined
}

export async function activityQuery(sql: SqlStorage, path: string, req: Request) {
  if (path === '/monitor') {
    const now = Date.now()
    const counts = sql.exec(`SELECT
      (SELECT count(*) FROM listings WHERE activity>=?) publicTables,
      (SELECT count(DISTINCT player) FROM online) onlinePlayers,
      (SELECT count(*) FROM events WHERE status='running') runningTournaments,
      (SELECT count(*) FROM events WHERE status='registering') registeringTournaments,
      (SELECT count(*) FROM events WHERE (status='registering' AND coalesce(json_extract(data,'$.registrationClosesAt'),created+1800000)<?)
        OR (status IN ('running','settling') AND updated<?)) staleTournaments,
      (SELECT count(*) FROM hands WHERE played>=?) handsLastHour,
      (SELECT max(played) FROM hands) lastHandAt`,
      now-day,now-5*60000,now-10*60000,now-3600000).toArray()[0]!
    return Response.json({ ...counts, checkedAt: now, status: counts.staleTournaments ? 'degraded' : 'healthy' })
  }
  const { player, game, limit, offset, status,format,gameType,tableId,sponsor,joined } = await req.json<{
    player: string; game?: string; sponsor?:string;joined?:number; limit: number; offset: number; status?: string; format?:string; gameType?:string; tableId?:string
  }>()
  const now = Date.now()
  if (path === '/qualification' && player && joined) {
    const limited=checkReadLimit(sql,'promo:'+player,now)
    if(limited)return limited
    const opponents = new Set<string>()
    let hands=0
    // Only recorded hands since enrollment count, never client telemetry.
    const rows=sql.exec<{data:string}>(`SELECT h.data FROM dealt d JOIN hands h ON h.game=d.game
      WHERE d.player=? AND d.played>=? ORDER BY d.played DESC,d.game DESC LIMIT 100`,player,joined)
    for (const row of rows) {
      const h=JSON.parse(row.data) as {publicCash?:boolean;format:string;clubId?:string;truncated?:boolean;
        players:{id:string}[];actions:{playerId:string;automatic:boolean;chips:number}[]}
      if(!h.publicCash||h.format!=='cash'||h.clubId||h.truncated||h.players.some(p=>p.id===sponsor))continue
      if(!h.actions.some(a=>a.playerId===player&&!a.automatic&&a.chips>0))continue
      const others=h.actions.filter(a=>a.playerId!==player&&!a.automatic&&a.chips>0)
      if(!others.length)continue
      hands++
      for(const a of others)opponents.add(a.playerId)
      if(hands>=5&&opponents.size>=2)break
    }
    return Response.json({hands,opponents:opponents.size})
  }
  if (path === '/replay' && game && player) {
    const limited = checkReadLimit(sql,player,now)
    if (limited) return limited
    const row = sql.exec<{data:string; envelopes:string|null}>(`SELECT h.data, p.envelopes FROM dealt d
      JOIN hands h ON h.game=d.game LEFT JOIN private_replay p ON p.game=d.game
      WHERE d.player=? AND d.game=? AND d.played>=?`, player, game, now-retention).toArray()[0]
    if (!row) return Response.json({}, {status:404})
    const hand = JSON.parse(row.data)
    for (const action of hand.actions ?? []) delete action.decisionMs
    const sealed = row.envelopes && JSON.parse(row.envelopes)
    return Response.json({ hand, envelope: sealed?.[player], digests: sealed?._proof })
  }
  // Keep the exact lookup on the (player,game) key. An optional OR here
  // makes SQLite walk every newer deal before finding an old hand.
  const byGame = game == null ? '' : 'AND d.game=?'
  const rows = path === '/events'
    ? sql.exec<{data: string}>(`SELECT data FROM events WHERE json_extract(data,'$.clubId') IS NULL AND json_extract(data,'$.communityId') IS NULL AND (? IS NULL OR status=?)
        ORDER BY created DESC, id LIMIT ? OFFSET ?`,status ?? null,status ?? null,limit+1,offset).toArray()
    : sql.exec<{data: string}>(`SELECT h.data FROM dealt d JOIN hands h ON h.game=d.game
        WHERE d.player=? AND d.played>=? ${byGame}
        AND (? IS NULL OR json_extract(h.data,'$.format')=?)
        AND (? IS NULL OR json_extract(h.data,'$.gameType')=?)
        AND (? IS NULL OR json_extract(h.data,'$.tableId')=?)
        ORDER BY d.played DESC,d.game DESC LIMIT ? OFFSET ?`,
        player,now-retention,...(game == null ? [] : [game]),format??null,format??null,gameType??null,gameType??null,tableId??null,tableId??null,limit+1,offset).toArray()
  const values = rows.slice(0,limit).map(r => JSON.parse(r.data))
  if (path === '/history') {
    for (const hand of values) {
      for (const action of hand.actions ?? []) delete action.decisionMs
    }
  }
  const hasMore = rows.length > limit
  return Response.json({
    [path === '/events' ? 'tournaments' : 'history']: values,
    ...(game ? { gameId: game } : {}),
    pagination: { limit, offset, hasMore, nextOffset: hasMore ? offset + limit : null }
  })
}
