import type {MatchSeat} from './match-admission'
import type { SeatHour } from './seat-telemetry'
import { credit, initializeProgression, readProgress, type ProgressNotice } from './progression'
import {pairSignals} from './safety'
import { platformReport } from './operations'
import { checkReadLimit, initializeActivity, activityQuery, publishEvent, readScores, recordDetail } from './poker-activity'
import type { tournamentView } from './sit-and-go'
import type { GameTableState } from './game-table-do'
// Only the game objects publish summaries. The Worker exposes read-only projections.
export interface TableSummary {
  id: string
  name: string
  gameType: string
  members?:MatchSeat[]
  reserved?:number
  timeBank?:number
  gameFormat?:string
  bettingStructure?: string
  smallBlind: number
  bigBlind: number
  minBuyIn: number
  maxBuyIn: number
  maxPlayers: number
  playerCount: number
  isActive: boolean
  createdAt: number
  lastActivity: number
  revision: number
  totals?: { hands: number; chips: number; flopPlayers: number; recent: number[] }
}

interface Query {
  filters: {
    stakes?: string[]
    seatsAvailable?: string
    gameType?: string
    minStakes?: number
    maxStakes?: number
    search?: string
    occupiedOnly?: boolean
    hasSeats?: boolean
  }
  sort?: { field: string; direction: string }
  cursor?: string
  limit: number
}

export type Result = {
  sealed?: Record<string, string>
  detail?: {
    communityId?:string
    publicCash?:boolean
    dealCommitment?:string
    clubId?:string|undefined
    durationMs?: number
    tableName?: string
    blindPosts?: NonNullable<NonNullable<GameTableState['game']>['blindPosts']>
    tableNumber?: number
    round?: number
    gameId: string
    gameType: string
    format: 'cash' | 'tournament'
    dealerId: string
    smallBlindId: string
    bigBlindId: string
    smallBlind: number
    actions: NonNullable<GameTableState['actions']>
    truncated: boolean
    communityCards: unknown[]
    showdown: { playerId: string; cards: unknown[] }[]
    pots: unknown[]
    refunds: unknown[]
    winners: unknown[]
  }
  hand: number
  time: number
  blind: number
  players: { id: string; username?: string; seat?: number; paid: number; award: number }[]
}

function metrics(row: TableSummary, now: number) {
  const t = row.totals
  return {
    avgPot: t?.hands ? t.chips / t.hands : 0,
    handsPerHour: t?.recent.filter(time => now - time < 3600000).length ?? 0,
    playersPerFlop: t?.hands ? t.flopPlayers / t.hands : 0,
  }
}

export class LobbyDirectory {
  protected readonly sql: SqlStorage

  protected readonly state: DurableObjectState
  constructor(state: DurableObjectState) {
    this.state = state
    this.sql = state.storage.sql
    initializeActivity(this.sql)
    initializeProgression(this.sql)
    this.sql.exec('CREATE TABLE IF NOT EXISTS staff_rooms (id TEXT PRIMARY KEY, updated INTEGER, summary TEXT)')
    this.sql.exec('CREATE INDEX IF NOT EXISTS staff_updated ON staff_rooms(updated DESC,id)')
    this.sql.exec(`CREATE TABLE IF NOT EXISTS listings (
      id TEXT PRIMARY KEY, activity INTEGER, revision INTEGER, summary TEXT
    )`)
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS online (room TEXT, player TEXT, PRIMARY KEY(room, player))'
    )
    this.sql.exec('CREATE INDEX IF NOT EXISTS online_player ON online(player,room)')
    this.sql.exec('CREATE INDEX IF NOT EXISTS online_room ON online(room,player)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS recorded (room TEXT PRIMARY KEY, hand INTEGER)')
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS scores (player TEXT, day INTEGER, hands INTEGER, wins INTEGER, paid INTEGER, net INTEGER, bb REAL, played INTEGER, PRIMARY KEY(player, day))'
    )
    this.sql.exec('CREATE INDEX IF NOT EXISTS listings_activity ON listings(activity)')
  }

  // Optional observers run after the directory transaction commits.
  protected competitiveHand?(result: Result):void
  protected competitiveEvent?(event: ReturnType<typeof tournamentView>):void
  protected progressionChanged?(notices:ProgressNotice[]):void
  protected presenceChange?(player: string, online: boolean): void
  protected seatMetrics?(room:string,counts:SeatHour):void
  protected matchListing?(row:TableSummary):void
  protected matchCounts?():Map<string,{held:number;waiting:number}>
  protected seatsOpen?(table: string, revision: number): void
  protected tournamentFinished?(event: ReturnType<typeof tournamentView>): void

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if(path==='/statistics-limit' && request.method==='POST'){
      const key = await request.text()
      return this.state.storage.transactionSync(()=>
        checkReadLimit(this.sql,'statistics:'+key,Date.now()) ?? new Response(null,{status:204}))
    }
    if (path === '/progression' && request.method==='POST') {
      const {player}=await request.json<{player:string}>()
      return Response.json(readProgress(this.sql,player))
    }
    if (path === '/staff') {
      const {kind, id, limit, offset, month} = await request.json<{
        kind:string; id:string; limit:number; offset:number; month?:string
      }>()
      if (kind === 'checkpoint') return Response.json({bookmark:await this.state.storage.getCurrentBookmark()})
      if (kind === 'operations') return Response.json(platformReport(this.sql,Date.now(),month))
      if (kind === 'connections') return Response.json(this.sql.exec(
        'SELECT room FROM online WHERE player=? LIMIT 40',id).toArray())
      if (kind === 'rooms') return Response.json(this.sql.exec<{summary:string;updated:number}>(
        `SELECT summary,updated FROM staff_rooms WHERE updated>? OR
         (json_extract(summary,'$.status')='registering' AND json_extract(summary,'$.startsAt')>?)
         ORDER BY updated DESC,id LIMIT ? OFFSET ?`,Date.now()-86400000,Date.now(),limit,offset)
        .toArray().map(row=>({...JSON.parse(row.summary),updated:row.updated})))
      if(kind==='reminders'){
        const now=Date.now()
        return Response.json(this.sql.exec(`SELECT events.id event, d.value player,
          json_extract(events.data,'$.startsAt') starts FROM events,
          json_each(events.data,'$.entrants') d WHERE events.status='registering'
          AND COALESCE(json_extract(events.data,'$.paused'),0)=0 AND json_extract(events.data,'$.startsAt')>? AND json_extract(events.data,'$.startsAt')<=?
          ORDER BY starts,event,player LIMIT 100 OFFSET ?`,now,now+900000,offset).toArray())
      }
      if(kind==='integrity'){
        const hands=this.sql.exec<{data:string}>('SELECT data FROM hands WHERE played>=? ORDER BY played DESC LIMIT 1000',Date.now()-7*86400000)
        function* recent(){ for(const row of hands)yield JSON.parse(row.data) }
        return Response.json(pairSignals(recent(),id).slice(offset,offset+limit))
      }
      if (kind === 'hands') return Response.json(this.sql.exec<{data:string}>(
        `SELECT data FROM hands WHERE played>=? AND (?='' OR game=? OR game IN
          (SELECT game FROM dealt WHERE player=?) OR json_extract(data,'$.tableId')=?)
         ORDER BY played DESC,game DESC LIMIT ? OFFSET ?`,
        Date.now()-90*86400000,id,id,id,id,limit,offset).toArray().map(row=>JSON.parse(row.data)))
      return new Response(null,{status:404})
    }
    if (['/events','/history','/monitor','/replay','/qualification'].includes(path)) return activityQuery(this.sql, path, request)
    if (path === '/activity' && request.method === 'PUT') {
      const { room, online, results, event, summary, telemetry } = await request.json<{
        telemetry?:SeatHour
        room: string
        summary?: {private?:boolean;clubId?:string}
        online: string[]
        results: Result[]
        event?: ReturnType<typeof tournamentView>
      }>()
      const notices:ProgressNotice[]=[]
      const transitions = new Map<string, boolean>()
      this.state.storage.transactionSync(() => {
        if (summary) this.sql.exec(`INSERT INTO staff_rooms VALUES(?,?,?)
          ON CONFLICT(id) DO UPDATE SET summary=excluded.summary,updated=excluded.updated
          WHERE staff_rooms.summary<>excluded.summary OR staff_rooms.updated<excluded.updated-60000`,
          room,Date.now(),JSON.stringify(summary))
        const competitive = summary?.private === false && !summary.clubId
        if (event) {
          publishEvent(this.sql, event, notices)
          if (competitive && event.status==='completed' && !event.clubId) this.competitiveEvent?.(event)
        }
        // Stable presence needs no writes even if every hand republishes.
        const previous = new Set([...this.sql.exec<{player:string}>('SELECT player FROM online WHERE room=?',room)].map(r=>r.player))
        for (const id of new Set(online))
          if (!previous.delete(id)) {
            this.sql.exec('INSERT INTO online VALUES (?,?)',room,id)
            transitions.set(id,true)
          }
        for (const id of previous) {
          this.sql.exec('DELETE FROM online WHERE room=? AND player=?',room,id)
          transitions.set(id,false)
        }
        // A table retries in ascending hand order. Commit its high-water mark
        // and daily totals together so a lost response cannot double-count.
        for (const r of results) {
          const written = this.sql
            .exec(
              'INSERT INTO recorded VALUES (?,?) ON CONFLICT(room) DO UPDATE SET hand=excluded.hand WHERE excluded.hand>recorded.hand RETURNING hand',
              room,
              r.hand
            )
            .toArray()
          if (!written.length) continue
          if (r.detail?.format !== 'tournament') {
            for(const p of r.players) credit(this.sql,p.id,r.time,{cashHands:1,cashWins:Number(p.award>0)},notices)
          }
          recordDetail(this.sql, room, r)
          if (competitive && r.detail?.format==='cash' && !r.detail.clubId) this.competitiveHand?.(r)
          if (r.detail?.format === 'tournament' || r.detail?.clubId || r.detail?.communityId) continue
          for (const { id, paid, award } of r.players) {
            this.sql.exec(
              `INSERT INTO scores VALUES (?,?,1,?,?,?,?,?)
              ON CONFLICT(player,day) DO UPDATE SET hands=hands+1,wins=wins+excluded.wins,
              paid=paid+excluded.paid,net=net+excluded.net,bb=bb+excluded.bb,played=max(played,excluded.played)`,
              id,
              Math.floor(r.time / 86400000),
              Number(award > 0),
              paid,
              award - paid,
              (award - paid) / r.blind,
              r.time
            )
          }
        }
      })
      if(telemetry){
        try { this.seatMetrics?.(room,telemetry) }
        catch { console.warn('Seat metrics unavailable') }
      }
      if(notices.length)this.progressionChanged?.(notices)
      for (const [id, active] of transitions)
        if (!this.sql.exec('SELECT 1 FROM online WHERE player=? AND room<>? LIMIT 1',id,room).toArray().length)
          this.presenceChange?.(id, active)
      if (event?.status === 'completed') this.tournamentFinished?.(event)
      return new Response(null, { status: 204 })
    }
    if (path === '/presence')
      return Response.json(
        [...this.sql.exec('SELECT DISTINCT player FROM online')].map(r => r.player)
      )
    if (path === '/scores') {
      const { start, end, player, gameType = 'all' } = await request.json<{
        start: number
        end: number
        player: string | null
        gameType?: string
      }>()
      return Response.json(readScores(this.sql, start, end, player, gameType))
    }
    if (path !== '/tables') return new Response(null, { status: 404 })
    const cutoff = Date.now() - 24 * 3600_000
    if (request.method === 'PUT') {
      const row = await request.json<TableSummary>()
      if (row.lastActivity >= cutoff) {
        const updated = this.sql.exec(
          `INSERT INTO listings VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET activity=excluded.activity,
            revision=excluded.revision, summary=excluded.summary
          WHERE excluded.revision >= listings.revision`,
          row.id,
          row.lastActivity,
          row.revision,
          JSON.stringify(row)
        )
        if(updated.rowsWritten)this.matchListing?.(row)
        if (updated.rowsWritten && row.playerCount < row.maxPlayers)
          this.seatsOpen?.(row.id, row.revision)
      }
      return new Response(null, { status: 204 })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const { filters, sort, cursor, limit } = await request.json<Query>()
    const offset = Number(cursor ?? 0)
    const seats = filters.seatsAvailable
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (seats && !/^\d+(-\d+)?$/.test(seats))
    ) {
      return new Response('Invalid pagination or seat range', { status: 400 })
    }
    const [min, max] = (seats || '0-10').split('-').map(Number)
    this.sql.exec('DELETE FROM listings WHERE activity < ?', cutoff)
    const occupancy=this.matchCounts?.()
    const openings=(r:TableSummary)=>Math.max(0,r.maxPlayers-r.playerCount-(r.reserved??0)-(occupancy?.get(r.id)?.held??0))
    const rows: TableSummary[] = []
    for (const { summary } of this.sql.exec<{ summary: string }>('SELECT summary FROM listings')) {
      const row: TableSummary = JSON.parse(summary)
      // Preserve addressability by ID and outstanding reservations. Retire idle
      // listings before sorting and pagination, without deleting table state.
      if (!row.playerCount && (filters.occupiedOnly || (!row.reserved && !occupancy?.has(row.id) &&
        (/^Quick Seat [0-9]+\/[0-9]+$/.test(row.name) || row.lastActivity < Date.now()-600000)))) continue
      const level = row.bigBlind <= 2 ? 'low' : row.bigBlind <= 10 ? 'medium' : 'high'
      const available = openings(row)
      if (row.bigBlind < (filters.minStakes ?? 0) || row.bigBlind > (filters.maxStakes ?? Infinity))
        continue
      if (filters.search && !row.name.toLowerCase().includes(filters.search)) continue
      if (filters.hasSeats !== undefined && filters.hasSeats !== available > 0) continue
      if (filters.gameType && filters.gameType !== row.gameType) continue
      if (
        filters.stakes?.length &&
        !filters.stakes.includes(level) &&
        !filters.stakes.includes(row.smallBlind + '/' + row.bigBlind)
      )
        continue
      if (available < min! || available > (max ?? min!)) continue
      rows.push(row)
    }
    const now = Date.now()
    const rank = (row: TableSummary) =>
      sort?.field === 'players'
        ? row.playerCount
        : sort?.field === 'stakes'
          ? row.bigBlind
          : sort?.field === 'avgPot'
            ? metrics(row, now).avgPot
            : sort?.field === 'handsPerHour'
              ? metrics(row, now).handsPerHour
              : row.createdAt
    const direction = sort?.direction === 'asc' ? 1 : -1
    rows.sort((a, b) => direction * (rank(a) - rank(b)) || a.id.localeCompare(b.id))
    const tables = rows.slice(offset, offset + limit).map(row => ({
      id: row.id,
      name: row.name,
      gameType: row.gameType,
      bettingStructure: row.bettingStructure ?? null,
      isActive: row.isActive,
      minBuyIn: row.minBuyIn,
      maxBuyIn: row.maxBuyIn,
      createdAt: new Date(row.createdAt).toISOString(),
      stakes: { smallBlind: row.smallBlind, bigBlind: row.bigBlind, currency: 'chips' },
      seats: {
        total: row.maxPlayers,
        occupied: row.playerCount,
        available: openings(row),
      },
      statistics: metrics(row, now),
      waitingList: occupancy?.get(row.id)?.waiting??0,
    }))
    const hasMore = offset + limit < rows.length
    return Response.json({
      tables,
      pagination: {
        total: rows.length,
        hasMore,
        cursor: hasMore ? String(offset + limit) : undefined,
      },
    })
  }
}
