import { communityRoster, publishCommunity, reserveCommunity, standings, type CommunityRoom } from './community-room'
import {fitsTable,type MatchRequest,type MatchSeat} from './match-admission'
import { seatHour, type SeatHour } from './seat-telemetry'
import {admitSeat, launchError, readLaunch, type LaunchFeature} from './launch'
import { commitDeal } from './deal-proof'
import { sealCards } from './replay-cards'
import {chatAllowed} from './safety'
import { openClubRoom, clubRoster, publishClub, reserveLeagueRoom } from './club-room'
import { boardState, saveBoard, startTournament, validSettings, type EventSettings, prepareTournamentHand, settleTournament, tournamentView, type SitAndGo } from './sit-and-go'
import {
  PlayerStatus,
  GamePhase,
  createWebSocketMessage,
  type Player,
  type Card,
  type TableConfig,
} from '@primo-poker/shared'
import {
  showdownCards,
  act,
  foldOnExit,
  running,
  startHand,
  ordered,
  type CashGame,
} from './cash-engine'
import type { TableSummary, Result } from './lobby-directory'
import { sendWallet } from './signed-wallet'
import type { TableFunds } from './wallet-manager-do'

export interface PlayerConnection {
  websocket: WebSocket
  playerId: string
  username: string
  isConnected: boolean
  lastHeartbeat: number
}

export interface SpectatorInfo {
  id: string
  username: string
  joinedAt: number
}

export interface SeatReservation {
  playerId: string
  username: string
  seatIndex: number
  reservedAt: number
  expiresAt: number
}

export interface GameTablePlayer extends Omit<Player, 'isDealer'> {
  chips: number
  currentBet: number
  hasActed: boolean
  isFolded: boolean
  holeCards: Card[]
  holdId?: string
  waiting?: boolean
  leaving?: boolean
  matchKey?:string
  autoConsolidate?:boolean
  waitingSince?: number
  awaitingArrival?: boolean
  disconnectAt?: number
  idleUntil?: number
  socketId?: string
  socketIds?: string[]
}

export interface GameTableState {
  seatHour?:SeatHour
  replayCards?: Record<string, Record<string, string>>
  community?: CommunityRoom
  clubId?: string
  clubClosed?: boolean
  seasonId?:string
  clubUsage?: { inputs:number; saves:number; socketMessages:number; alarms:number }
  config: TableConfig
  tableId: string
  players: Map<string, GameTablePlayer>
  spectators: Map<string, SpectatorInfo>
  seatReservations: Map<number, SeatReservation>
  game: CashGame | null
  deck: Card[]
  lastActivity: number
  createdAt: number
  lobbyRevision: number
  buttonPosition: number
  buttonPlayerId: string | null
  handNumber: number
  totals?: TableSummary['totals']
  results?: Result[]
  tournament?: SitAndGo
  actions?: { playerId: string; phase: string; action: string; chips: number; raised: boolean; automatic: boolean; decisionMs?: number }[]
  actionsTruncated?: boolean
  retryActivity?: number
  nextHand?: number
  drain?: boolean
  resumeAt?: number
  indexedSeats?: boolean
  pending?: TableFunds & { seat?: GameTablePlayer }
}

interface Identity {
  playerId: string
  username: string
  socketId: string
  sessionId?: string
  windowStart?: number
  messages?: number
  chats?: number
  syncs?: number
  synced?: number
  tableNumber?:number
}
const grace = 30_000
const idle = 120_000
const failure = (error: string, status = 400, code?:string) =>
  Response.json({ success: false, error,code }, { status })

export class GameTableDurableObject {
  private state!: GameTableState
  constructor(
    private durableObjectState: DurableObjectState,
    private env: {
      DB?: D1Database
      DATABASE_ENCRYPTION_KEY?: string
      ENVIRONMENT?: string
      WALLET_DO: DurableObjectNamespace
      WALLET_HMAC_SECRET: string
      LOBBY_COORDINATOR: DurableObjectNamespace
    }
  ) {
    // Opt-in liveness frames are answered by Cloudflare during hibernation.
    if (typeof WebSocketRequestResponsePair !== 'undefined')
      durableObjectState.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair('ping','pong'))
  }

  private sampledUsage?:GameTableState['clubUsage']
  private sides=new Map<string,string>()
  private roster = new Map<string,string>()
  private manager(id:string){
    const role=this.roster.get(id)
    return role==='owner'||role==='manager'
  }

  private lastOnline: string | undefined

  private async publishActivity() {
    const ns = this.env.LOBBY_COORDINATOR
    const t = this.state
    if (!ns) return
    const sockets = this.sockets()
    const online = [...new Set(sockets.map(s => s.info.playerId))].sort()
    const event = t.tournament ? tournamentView(t) : undefined
    const summary = {
      id: t.tableId, clubId:t.clubId, name: t.config.name, private: !!(t.config.password || t.config.isPrivate),
      format: t.config.gameFormat, players: t.players.size, online: online.length,
      sockets:sockets.length,spectators:online.filter(id=>!t.players.has(id)).length,
      status: event?.status ?? (running(t) ? 'running' : 'waiting'),
      handNumber: t.handNumber, tableCount: event?.tables.length ?? 1,
      startsAt: event?.startsAt,
    }
    const key = JSON.stringify([summary, t.seatHour]) + online.join(',') + (event ? JSON.stringify([event.status, event.entrants, event.handNumber, event.eliminated, event.paused, event.waitlisted, event.tables, t.game?.deadline, t.tournament?.boards?.map(b => b.game?.deadline)]) : '')
    if (!t.results?.length && key === this.lastOnline && !t.retryActivity) return
    try {
      const response = await ns.get(ns.idFromName('main-lobby')).fetch('http://internal/activity', {
        method: 'PUT',
        body: JSON.stringify({ room: t.tableId, online, event, summary, telemetry:t.seatHour, results: t.results ?? [] }),
      })
      if (!response.ok) throw Error('Activity unavailable')
      if(t.community)await publishCommunity(this.env.DB!,t,summary)
      if(t.clubId){
        const players=await publishClub(this.env.DB!,t,summary)
        if(players.length)await ns.get(ns.idFromName('main-lobby')).fetch('https://internal/inbox/push',{
          method:'POST',body:JSON.stringify({players})
        })
      }
      this.lastOnline = key
      if (!t.results?.length && !t.retryActivity) return
      delete t.results
      delete t.retryActivity
    } catch {
      t.retryActivity = Date.now() + 15000
    }
    await this.save()
  }

  private lastListing = ''
  private listedAt = 0

  private async publishListing(): Promise<void> {
    const directory = this.env.LOBBY_COORDINATOR as DurableObjectNamespace | undefined
    const { config, tableId, players, createdAt, lastActivity, lobbyRevision } = this.state
    if (this.state.tournament || !directory || config.id !== tableId || config.isPrivate || config.password) return
    const isActive = running(this.state)
    const members:MatchSeat[]=ordered(this.state).map(p=>({
      id:p.id,seat:p.position!.seat,key:p.matchKey,
      movable:players.size===1 && !isActive && !this.state.nextHand && !this.state.pending &&
        !this.state.seatReservations.size && p.autoConsolidate && p.holdId && p.socketId &&
        !p.leaving && !p.disconnectAt ? {hold:p.holdId,chips:p.chips}:undefined
    }))
    const reserved=this.state.seatReservations.size
    const key = JSON.stringify([members,reserved,isActive,this.state.totals?.hands])
    if (this.lastListing === key && Date.now() - this.listedAt < 60_000) return
    const { id, name, gameType, smallBlind, bigBlind, minBuyIn, maxBuyIn, maxPlayers } = config
    const summary: TableSummary = {
      id,
      name,
      gameType,
      bettingStructure: config.bettingStructure,
      members,reserved,timeBank:config.timeBank,gameFormat:config.gameFormat,
      smallBlind,
      bigBlind,
      minBuyIn,
      maxBuyIn,
      maxPlayers,
      ...(this.state.totals && { totals: this.state.totals }),
      playerCount: players.size,
      isActive,
      createdAt,
      lastActivity,
      revision: lobbyRevision ?? 0,
    }
    try {
      const lobby = directory.get(directory.idFromName('main-lobby'))
      const result = await lobby.fetch('http://internal/tables', {
        method: 'PUT',
        body: JSON.stringify(summary),
      })
      if (!result.ok) throw new Error('Directory unavailable')
      if (lobbyRevision === this.state.lobbyRevision) {
        this.lastListing = key
        this.listedAt = Date.now()
      }
    } catch {
      // Never turn a committed buy-in or hand into an apparent failure. Retry on next activity.
      this.lastListing = ''
      console.warn('Could not refresh table listing', tableId)
    }
  }
  private storage() {
    return this.durableObjectState.storage
  }

  // Serialize all inputs, including socket closes and alarms, across wallet RPCs.
  // Always reload a committed snapshot after an exception or hibernation.
  private async load(closingSocketId?: string) {
    const saved = await this.storage().get<GameTableState>('tableState')
    if (!saved || saved.config.id !== saved.tableId) return false
    const t = (this.state = {
      ...saved,
      players: new Map(saved.players),
      spectators: new Map(saved.spectators),
      seatReservations: new Map(saved.seatReservations),
    })
    if(!t.indexedSeats && this.env.DB && this.env.ENVIRONMENT){
      const records=ordered(t).filter(p=>p.holdId).map(p=>this.env.DB!.prepare(
        'INSERT OR IGNORE INTO launch_seats VALUES(?,?,?)').bind(p.holdId!,p.id,t.tableId))
      if(records.length)await this.env.DB.batch(records)
      t.indexedSeats=true
      await this.save()
    }
    if(t.community){
      const {roles,sides}=await communityRoster(this.env.DB!,t.tableId,t.community)
      this.roster=roles
      this.sides=sides
      // A change of allegiance before the deal requires a fresh funded registration.
      if(t.tournament?.status==='registering')for(const id of t.players.keys())
        if(sides.get(id)!==t.community.teams[id])this.roster.delete(id)
    }
    if(t.clubId){
      this.roster=await clubRoster(this.env.DB!,t.clubId)
      // Keep read-only inputs until the next normal save, without waking idle rooms.
      this.sampledUsage ??= t.clubUsage!
      t.clubUsage=this.sampledUsage
      t.clubUsage.inputs++
    }
    if(t.clubId||t.community){
      for(const ws of this.durableObjectState.getWebSockets()){
        const info=ws.deserializeAttachment() as Identity
        if(ws.readyState===1 && !this.roster.has(info.playerId)){this.send(ws,t.community?'community_access_revoked':'club_access_revoked',{clubId:t.clubId,tableId:t.tableId});ws.close(4003,t.community?'Community access revoked':'Club access revoked')}
      }
    }
    t.lobbyRevision ??= 0
    // Earlier builds persisted duplicate gameState and no per-hand ledger.
    // Keep their unfunded stacks isolated. Never create a wallet credit for them.
    delete (t as GameTableState & { gameState?: unknown }).gameState
    if (t.game && !t.game.contributions) {
      const g = t.game
      g.contributions = Object.fromEntries(ordered(t).map(p => [p.id, p.currentBet]))
      g.legacyPot = Math.max(0, g.pot - ordered(t).reduce((n, p) => n + p.currentBet, 0))
      g.pots = []
      if (running(t)) g.deadline = Date.now() + grace
      await this.save()
    }
    if (t.pending) {
      await this.completeFunds()
      await this.changed()
    }
    if(t.clubId||t.community)await this.reconcileClub()
    // Recover if eviction followed the final action or the last entry hold,
    // before changed() scheduled the next deal or recorded the result.
    if (this.needsRoundRecovery() ||
        (t.game?.phase === GamePhase.FINISHED && t.game.winners && !t.game.announced) ||
        (t.tournament?.status === 'registering' && !t.tournament.startsAt && !t.tournament.paused && t.players.size === t.config.maxPlayers) ||
        t.tournament?.status === 'settling' ||
        (t.tournament?.status === 'cancelled' && !t.tournament.finishedAt))
      await this.changed()
    // If the process lost a socket without delivering a close event, start
    // grace once. Normal hibernation retains sockets and their attachments.
    // A spectator burst must not deserialize every viewer for each sync.
    // Older connections have no tags. Fall back before declaring a seat lost.
    let legacy: ReturnType<typeof this.sockets> | undefined
    for (const p of t.players.values()) {
      // The close handler owns the final transition for this socket.
      if (!p.socketId || p.leaving || p.socketId === closingSocketId) continue
      const tagged = this.durableObjectState.getWebSockets('seat:' + p.id)
      if (tagged.some(ws => ws.readyState === 1 && ws.deserializeAttachment()?.socketId === p.socketId)) continue
      const sockets = legacy ??= this.sockets()
      if (!sockets.some(x => x.info.socketId === p.socketId)) {
        const other = sockets.find(x => x.info.playerId === p.id)
        if (other) p.socketId = other.info.socketId
        else {
          delete p.socketIds
          delete p.socketId
          p.disconnectAt = Date.now() + grace
        }
        await this.save()
      }
    }
    return true
  }

  private needsRoundRecovery() {
    const e = this.state.tournament, boards = e?.boards
    return !!boards?.length && !e?.roundSettled &&
      (boards.some(b => b.game?.winners && !b.game.announced) || boards.every(b => b.game?.announced))
  }

  private async save() {
    const t = this.state
    t.lastActivity = Date.now()
    t.lobbyRevision++
    if(t.clubUsage)t.clubUsage.saves++
    const deadlines = [
      t.nextHand,t.resumeAt,t.drain&&!running(t)?Date.now()+5000:undefined,
      t.tournament?.status === 'registering' ? Math.max(t.resumeAt??0,t.tournament.expiresAt) : undefined,
      t.retryActivity,
      t.game?.deadline,
      ...(t.tournament?.boards ?? []).map(b => b.game?.deadline),
      this.needsRoundRecovery() ? Date.now()+5000 : undefined,
      this.canPromote() && !t.resumeAt ? Date.now()+5000 : undefined,
      ...ordered(t).flatMap(p => [p.disconnectAt, p.idleUntil]),
      ...Array.from(t.seatReservations.values(), r => r.expiresAt),
    ].filter((n): n is number => n !== undefined)
    if (t.tournament && (t.tournament.status === 'settling' ||
        (t.tournament.status === 'cancelled' && t.players.size) ||
        (!t.resumeAt && t.tournament.status === 'registering' && !t.tournament.startsAt && !t.tournament.paused && t.players.size === t.config.maxPlayers))) {
      deadlines.push(Date.now() + 5000)
    }
    if (t.pending || ordered(t).some(p => p.leaving && (!running(t) || p.chips > 0))) {
      deadlines.push(Date.now() + 5000)
    }
    const data = {
      ...t,
      players: [...t.players],
      spectators: [...t.spectators],
      seatReservations: [...t.seatReservations],
    }
    await this.storage().transaction(async txn => {
      await txn.put('tableState', data)
      if (deadlines.length) await txn.setAlarm(Math.min(...deadlines))
      else await txn.deleteAlarm()
    })
  }

  private launchDB(){return this.env.ENVIRONMENT ? this.env.DB : undefined}

  private async blocked(id:string,feature?:LaunchFeature,financial=false){
    const issue=launchError((await readLaunch(this.launchDB(),id)).status,feature,financial)
    return issue && failure(issue.message,issue.status,issue.code)
  }

  private async completeFunds(): Promise<Response | undefined> {
    const t = this.state
    const { seat, ...op } = t.pending!
    const db=this.launchDB()
    if(db && seat && !await admitSeat(db,op.holdId,op.playerId,t.tableId)){
      delete t.pending
      await this.save()
      return failure('Concurrent player limit reached',409,'PLAYER_CAPACITY')
    }
    const freeSlot=()=>db?.prepare('DELETE FROM launch_seats WHERE hold=?').bind(op.holdId).run()
    op.tableName = t.config.name
    op.tournament = !!t.tournament
    const ns = this.env.WALLET_DO
    const response = await sendWallet(
      ns.get(ns.idFromName('global-wallet')),
      new Request('https://wallet/wallet/table-funds', {
        method: 'POST',
        body: JSON.stringify(op),
      }),
      this.env
    )
    if (!response.ok) {
      if (op.kind === 'reserve' && [400, 409].includes(response.status)) {
        await freeSlot()
        delete t.pending
        await this.save()
        return response
      }
      // Leave the journal intact. Never reopen a seat during an uncertain payout.
      throw Error('Waiting for wallet confirmation')
    }
    if(!seat)await freeSlot()
    delete t.pending
    if (seat) {
      if(!t.tournament){
        seat.waitingSince=Date.now()
        seatHour(t).joins++
      }
      t.players.set(seat.id, seat)
      if (t.tournament?.waitlist) t.tournament.waitlist = t.tournament.waitlist.filter(w => w.id !== seat.id)
      t.spectators.delete(seat.id)
      t.seatReservations.delete(seat.position!.seat)
    } else {
      if(t.players.get(op.playerId)?.waitingSince!=null)seatHour(t).abandoned++
      t.players.delete(op.playerId)
    }
    await this.save()
    return undefined
  }

  private async release(p: GameTablePlayer, amount = p.chips) {
    const t = this.state
    const tableNumber = this.assigned(p.id)?.number
    if (!p.leaving && this.sockets().some(s => s.info.playerId === p.id)) {
      t.spectators.set(p.id, {id:p.id, username:p.username, joinedAt:Date.now()})
    }
    if (p.holdId) {
      t.pending = {
        kind: 'settle',
        ...(t.tournament&&!t.tournament.field.length?{cancelEntry:true}:{}),
        playerId: p.id,
        holdId: p.holdId,
        amount,
        tableId: t.tableId,
      }
      await this.save()
      await this.completeFunds()
    } else t.players.delete(p.id)
    if (!running(t) && t.players.size < 2 && !t.nextHand) {
      t.game = null
      delete t.nextHand
    }
    if (!t.tournament) this.broadcast('seat_availability_update', {
      seatIndex: p.position!.seat,
      available: true,
      reserved: false,
    })
    const finish=t.tournament?.finishes?.find(f=>f.playerId===p.id && f.place>1)
    if(finish) for(const {ws,info} of this.sockets()) {
      if(info.playerId===p.id) this.send(ws,'tournament_eliminated',{
        eventId:t.tableId,round:t.handNumber,tableNumber:tableNumber??1,...finish
      })
    }
    this.broadcast('player_stood_up', {
      playerId: p.id,
      seatIndex: p.position!.seat,
      chipCount: amount,
      ...(tableNumber ? { tableNumber } : {}),
    })
  }

  private async retireLegacySeats() {
    for (const p of ordered(this.state)) {
      if (!p.holdId) await this.release(p)
    }
  }

  private async flushExits() {
    for (const p of ordered(this.state)) {
      if (p.leaving && (!running(this.state) || p.chips > 0)) await this.release(p)
    }
  }

  private canPromote() {
    const t = this.state, e = t.tournament
    return e?.status === 'registering' && !e.paused && e.waitlist?.length &&
      t.players.size < t.config.maxPlayers && Date.now() < e.expiresAt
  }

  // A queue entry is explicit consent to reserve on promotion. A rejected
  // reservation advances the queue. An uncertain one stays in the journal.
  private async promote() {
    const t = this.state
    while (this.canPromote()) {
      const queue = t.tournament!.waitlist!
      const first = queue[0]!
      const result = await this.join(first.id, first.username, t.config.minBuyIn, undefined, undefined, true)
      if (!result.ok) {
        if(['FEATURE_DISABLED','PLAYER_CAPACITY','MAINTENANCE','FINANCIAL_FREEZE'].includes((await result.clone().json<{code?:string}>()).code??''))return
        queue.shift()
        await this.changed()
      }
    }
  }

  private publicCash(){
    const t=this.state
    return !t.tournament && !t.clubId && !t.config.password && !t.config.isPrivate && t.config.gameFormat==='cash'
  }

  // Called under the same table lock for regular joins, Quick Seat, and socket
  // reservations. A queue offer holds capacity without funding a wallet seat.
  private async matchGate(player:string,key?:string){
    const t=this.state,ns=this.env.LOBBY_COORDINATOR
    if(!this.publicCash()||!ns||!this.env.ENVIRONMENT)return
    const free=this.seats().filter(s=>s.available||t.seatReservations.get(s.seatIndex)?.playerId===player).length
    const res=await ns.get(ns.idFromName('main-lobby')).fetch('https://internal/matches/admit',{
      method:'POST',body:JSON.stringify({room:t.tableId,player,key,free})
    })
    if(!res.ok)return failure('A waiting player has priority',res.status,'SEAT_HELD')
    return undefined
  }

  private async matchRoute(path:string,req:Request,id:string){
    const t=this.state,p=t.players.get(id)
    if(!this.publicCash()||!id)return failure('Table unavailable',404,'NO_MATCH')
    const data=await req.json<MatchRequest & {hold:string;enabled:boolean;username:string;tableId:string;seatIndex:number}>()
    if(path==='/match/status'){
      if(!p?.holdId || p.leaving) return Response.json({enabled:null,state:'absent',seatIndex:null,expiresAt:null})
      return Response.json({
        enabled:!!p.autoConsolidate,
        state:p.awaitingArrival?'awaiting_arrival':p.disconnectAt?'disconnected':'seated',
        seatIndex:p.position!.seat,
        expiresAt:p.disconnectAt ?? p.idleUntil ?? null
      })
    }
    if(path==='/match/consent'){
      if(!p?.holdId||p.leaving)return failure('No active cash seat',409,'SEAT_CHANGED')
      p.autoConsolidate=data.enabled
      await this.save()
      await this.publishListing()
      return Response.json({enabled:data.enabled})
    }
    if(path==='/match/notice'){
      const {tableId,seatIndex}=data
      for(const {ws,info} of this.sockets())if(info.playerId===id)
        this.send(ws,'table_moved',{tableId,seatIndex,sourceTableId:t.tableId})
      return new Response(null,{status:204})
    }
    if(!fitsTable(t.config,data)||t.drain)return failure('Table changed',409,'SEAT_CHANGED')
    if(path==='/match/check'){
      if(!t.players.size || p || !this.seats().some(s=>s.available) ||
        (running(t)&&id in t.game!.contributions))return failure('Destination changed',409,'SEAT_CHANGED')
      const blocked=await this.blocked(id,undefined,true)
      return blocked??(await this.matchGate(id,data.key))??new Response(null,{status:204})
    }
    if(path==='/match/out'){
      if(!p?.holdId || p.holdId!==data.hold || !p.autoConsolidate || p.chips!==data.buyIn ||
        p.leaving || p.disconnectAt || !p.socketId || t.players.size!==1 || t.seatReservations.size ||
        running(t) || t.nextHand || t.pending)return failure('Seat changed',409,'SEAT_CHANGED')
      const live=this.sockets().find(s=>s.info.playerId===id && s.info.sessionId)
      if(!live || !(await this.env.DB!.prepare(`SELECT 1 FROM sessions s WHERE s.id=? AND s.player_id=?
        AND s.expires_at>datetime('now') AND NOT EXISTS(SELECT 1 FROM account_restrictions
        WHERE player_id=? AND type='BAN' AND status='ACTIVE' AND (expires_at IS NULL OR expires_at>?))`)
        .bind(live.info.sessionId,id,id,Date.now()).first()))return failure('Reconnect first',409,'SEAT_CHANGED')
      const blocked=await this.blocked(id,undefined,true)
      if(blocked)return blocked
      await this.release(p)
      await this.changed()
      return Response.json({settled:true,username:p.username})
    }
    if(path==='/match/in'){
      if((data.source || data.requireOpponent) && !t.players.size)return failure('Destination empty',409,'SEAT_CHANGED')
      return this.join(id,data.username,data.buyIn,undefined,undefined,false,data)
    }
    return failure('Not found',404)
  }

  private async join(
    id: string,
    username: string,
    buyIn: number,
    password?: string,
    index?: number,
    registering = false,
    match?:MatchRequest,
    ticketId?:string
  ) {
    const t = this.state,
      c = t.config
    if((t.clubId||t.community)&&!this.roster.has(id))return failure('Membership required',403)
    if(t.community&&this.roster.get(id)==='viewer')return failure('Watch only',403,'SPECTATOR_ONLY')
    if(t.community?.away&&ordered(t).filter(p=>t.community!.teams[p.id]===this.sides.get(id)).length>=c.maxPlayers/2)
      return failure('Team full',409,'TEAM_FULL')
    if(t.drain)return failure('Table is settling for maintenance',503,'MAINTENANCE')
    if (registering !== !!t.tournament) return failure('Use tournament registration for tournament seats', 409)
    if (t.tournament && (t.tournament.status !== 'registering' || t.tournament.paused || Date.now() >= t.tournament.expiresAt)) return failure('Registration closed', 409)
    if (c.password && password !== c.password) return failure('Invalid table password', 403)
    if (t.players.has(id)) return failure('Already seated', 409)
    if (
      !['texas_holdem', 'omaha'].includes(c.gameType) ||
      !['no_limit', 'pot_limit'].includes(c.bettingStructure) ||
      c.ante ||
      ![c.smallBlind, c.bigBlind].every(Number.isSafeInteger) ||
      (!t.tournament && !['cash', 'heads_up'].includes(c.gameFormat))
    )
      return failure('Unsupported cash game')
    if (!running(t)) await this.retireLegacySeats()
    if (ordered(t).some(p => !p.holdId))
      return failure('Previous play-only seats must leave before funded play', 409)
    if (running(t) && id in t.game!.contributions) return failure('Wait until the next hand', 409)
    if (!Number.isSafeInteger(buyIn) || buyIn < c.minBuyIn || buyIn > c.maxBuyIn)
      return failure('Invalid buy-in')
    const seat = this.seats().find(
      s =>
        !s.playerId && (index === undefined || index === s.seatIndex) &&
        (s.available || registering || t.seatReservations.get(s.seatIndex)?.playerId === id)
    )
    if (!seat || seat.playerId) return failure('Seat unavailable', 409)
    const position = {
      seat: seat.seatIndex,
      isButton: false,
      isSmallBlind: false,
      isBigBlind: false,
    }
    const blocked=await this.blocked(id,registering?'tournaments':undefined,true)
    if(blocked)return blocked
    const gate=await this.matchGate(id,match?.key)
    if(gate)return gate
    if(t.community?.home)t.community.teams[id]=this.sides.get(id)!
    const holdId = crypto.randomUUID()
    const socketIds = this.sockets().filter(x => x.info.playerId === id).map(x => x.info.socketId)
    const socketId = socketIds[0]
    const player: GameTablePlayer = {
      id,
      username,
      email: '',
      chipCount: buyIn,
      chips: buyIn,
      holdId,
      position,
      status: PlayerStatus.ACTIVE,
      timeBank: c.timeBank,
      isFolded: false,
      currentBet: 0,
      hasActed: false,
      holeCards: [],
      waiting: running(t) || !!match?.source,
      ...(match?{matchKey:match.key,autoConsolidate:match.autoConsolidate}:{}),
      // A moved player cannot post blinds or face a turn while switching sockets.
      ...(match?.source ? { awaitingArrival:true, disconnectAt:Date.now()+grace } :
        socketId ? { socketId, socketIds } : t.tournament ? {} : { idleUntil: Date.now() + idle }),
    }
    t.pending = {
      kind: 'reserve',
      playerId: id,
      tableId: t.tableId,
      holdId,
      amount: buyIn,
      ...(ticketId?{ticketId}:{}),
      seat: player,
    }
    await this.save()
    const error = await this.completeFunds()
    if (error) return error
    if (!t.tournament) this.broadcast('seat_availability_update', {
      seatIndex: position.seat,
      available: false,
      reserved: false,
      playerId: id,
      username,
    })
    await this.changed()
    return Response.json({
      success: true,
      tableId: t.tableId,
      position,
      chipCount: player.chips,
      gameStarted: running(t),
      gameState: t.game,
      waiting: player.waiting,
    })
  }

  private async leave(id: string, stand = false) {
    const t = this.state,
      p = t.players.get(id)
    if (!p) return failure('Player not at table', 409)
    if (t.tournament && t.tournament.status !== 'registering')
      return failure('Tournament stacks stay in play until elimination', 409)
    if (stand && running(t) && !p.waiting && !p.isFolded)
      return failure('Finish the hand before standing', 409)
    p.leaving = true
    delete p.disconnectAt
    delete p.idleUntil
    foldOnExit(t, p)
    const pending = running(t) && !p.chips && !p.isFolded && !p.waiting
    if (stand && p.socketId) t.spectators.set(id, { id, username: p.username, joinedAt: Date.now() })
    if (!pending && running(t)) await this.release(p)
    await this.changed()
    await this.promote()
    return Response.json({
      success: true,
      pending,
      cashedOut: pending ? undefined : p.holdId ? p.chips : 0,
      chipCount: p.chips,
    })
  }

  private async action(
    id: string,
    action: string,
    amount?: number,
    ws?: WebSocket,
    automatic = false
  ) {
    const b = this.assigned(id)
    const t = boardState(this.state, b)
    // Some older clients send a stack-sized raise when short of the call.
    // Treat it as a call only if it really commits the entire remaining stack.
    const seat = t.players.get(id)
    if (
      action === 'raise' &&
      seat &&
      amount === seat.chips &&
      amount + seat.currentBet <= (t.game?.currentBet ?? 0)
    )
      action = 'call'
    const error = act(t, id, action, amount, automatic)
    if (error) return failure(error)
    if (automatic && action==='fold') seatHour(this.state).autoFolds++
    if (b) saveBoard(b, t)
    const p = t.players.get(id)!
    if (!t.tournament && !automatic && !p.socketId && !p.disconnectAt) p.idleUntil = Date.now() + idle
    await this.save()
    if (ws) this.send(ws, 'action_success', { action, amount, newChipCount: p.chips })
    this.broadcast('player_action', {
      playerId: id,
      username: p.username,
      automatic,
      action,
      amount,
      timestamp: Date.now(),
    }, b?.number)
    // The turn, counters and alarm are already committed above. Only a
    // finished hand needs the settlement and redeal path.
    if (running(t)) await this.publishTurn()
    else await this.changed()
    return Response.json({ success: true, action, amount })
  }

  private async captureCards(board: GameTableState, orders: Map<string, Card[]>) {
    const secret = this.env.DATABASE_ENCRYPTION_KEY
    if (!secret || !board.game) return
    const game = board.game.gameId
    try {
      const seats = ordered(board).filter(p => !p.waiting && p.holeCards.length)
      const envelopes = await sealCards(secret, game, seats)
      const order = orders.get(game)
      if (order && board.game.seats && board.game.blindPosts) {
        const proof = await commitDeal(secret, {
          tableId:board.tableId, gameId:game, gameType:board.config.gameType,
          dealerId:board.game.dealerId, seats:board.game.seats, blindPosts:board.game.blindPosts,
        }, order)
        // Only the commitment enters socket state. Hashes share the private
        // replay retention window. Never persist a second deck or any salts.
        envelopes._proof = JSON.stringify(proof.digests)
        board.game.dealCommitment = proof.commitment
      }
      ;(this.state.replayCards ??= {})[game] = envelopes
    } catch {
      console.warn('Private replay unavailable')
    }
  }

  private announce(board: GameTableState, tableNumber?: number) {
    const t = this.state, g = board.game
    if (g?.phase === GamePhase.FINISHED && g.winners && !g.announced) {
      g.announced = true
      if(t.community){
        t.community.recent.unshift({gameId:g.gameId,tableNumber:tableNumber??1,
          winners:g.winners.map(({playerId,amount})=>({playerId,amount}))})
        t.community.recent.length=Math.min(t.community.recent.length,5)
      }
      const time = Date.now()
      const totals = (t.totals ??= { hands: 0, chips: 0, flopPlayers: 0, recent: [] })
      totals.hands++
      totals.chips += g.winners.reduce((n, w) => n + w.amount, 0)
      totals.flopPlayers += g.flopPlayers ?? 0
      totals.recent = [...totals.recent.filter(at => time - at < 3600000), time]
      const results = (t.results ??= [])
      const sealed = t.replayCards?.[g.gameId]
      if (sealed) delete t.replayCards![g.gameId]
      results.push({
        ...(sealed && {sealed}),
        hand: tableNumber ? (t.tournament!.recorded = (t.tournament!.recorded ?? 0) + 1) : t.handNumber,
        detail: {
          ...(tableNumber ? { tableNumber, round: t.handNumber } : {}),
          ...(this.publicCash() && {publicCash:true}),
          ...(g.dealCommitment && {dealCommitment:g.dealCommitment}),
          tableName: t.config.name,
          durationMs: Math.max(0,time - new Date(g.timestamp).getTime()) || 0,
          ...(g.blindPosts && {blindPosts:g.blindPosts}),
          ...(t.community?{communityId:t.tableId}:{}),clubId:t.clubId, gameId: g.gameId, gameType: t.config.gameType,
          format: t.tournament ? 'tournament' : 'cash',
          dealerId: g.dealerId, smallBlindId: g.smallBlindId, bigBlindId: g.bigBlindId,
          smallBlind: t.config.smallBlind,
          actions: board.actions ?? [], truncated: !!board.actionsTruncated,
          communityCards: g.communityCards, showdown: showdownCards(board),
          pots: g.pots, refunds: g.refunds ?? [], winners: g.winners,
        },
        time,
        blind: t.config.bigBlind,
        players: (g.seats ?? Object.keys(g.contributions).map(id => ({id}))).map(seat => ({
          ...seat,
          paid: g.contributions[seat.id] ?? 0,
          award: g.winners!.find(w => w.playerId === seat.id)?.amount ?? 0,
        })),
      })
      t.retryActivity = time + 15000
      if (g.pots.some(p => (p.awards?.length ?? 0) > 1)) {
        console.info('poker_split_pot', JSON.stringify({
          gameId:g.gameId, gameType:t.config.gameType, board:g.communityCards,
          pots:g.pots.map(p => ({amount:p.amount, eligible:p.eligible.length, shares:p.awards?.map(a => a.amount)}))
        }))
      }
      this.broadcast('hand_complete', {
        dealCommitment: g.dealCommitment,
        gameId: g.gameId,
        winners: g.winners,
        refunds: g.refunds ?? [],
        showdown: showdownCards(board),
        pots: g.pots,
        communityCards: g.communityCards,
      }, tableNumber)
    }
  }

  private async tournamentRound(started: boolean, previous:Map<string,number>, orders:Map<string,Card[]>) {
    const t = this.state, e = t.tournament!, boards = e.boards!
    if (started) await Promise.all(boards.map(b => this.captureCards(boardState(t, b), orders)))
    await this.save()
    if(started && previous.size) for(const {ws,info} of this.sockets()){
      const from=previous.get(info.playerId), to=this.assigned(info.playerId)?.number
      if(from && to && from!==to)this.send(ws,'tournament_moved',{
        eventId:t.tableId,round:t.handNumber,fromTable:from,toTable:to
      })
    }
    for (const b of boards) {
      const board = boardState(t, b)
      if (started) this.broadcast('game_started', { ...b.game, players: this.players(board) }, b.number)
      this.announce(board, b.number)
    }
    if (started) for (const {ws, info} of this.sockets()) this.privateCards(ws, info.playerId)
    if (!e.roundSettled && boards.every(b => b.game?.announced)) {
      await settleTournament(t, (p, amount) => this.release(p, amount))
      e.roundSettled = true
      if (e.finishedAt) this.broadcast('tournament_complete', tournamentView(t))
      else t.nextHand = Date.now() + 3500
    }
    await this.save()
    await this.publishTurn()
  }

  private async publishTurn() {
    const t = this.state
    await this.publishActivity()
    if (t.tournament?.boards) {
      for (const {ws, info} of this.sockets())
        this.send(ws, 'table_state_update', this.view(info.playerId,this.selection(info)))
    } else {
      await this.publishListing()
      this.broadcast('table_state_update', this.view())
    }
    if(t.tournament?.finishedAt && (t.clubId||t.community)) for(const {ws} of this.sockets())ws.close(1000,'Club event ended')
  }

  // A single durable alarm drives the hand clock, reconnect grace and wallet retries.
  private async changed() {
    const t = this.state
    // Legacy play-only chips never had a wallet hold. Retire those seats
    // between hands so an old room can accept funded seats after a deploy.
    if (!running(t)) await this.retireLegacySeats()
    // The table snapshot has a size limit. If the directory is unavailable,
    // finish the current hand but bound the number of undelivered histories.
    if (!running(t) && !t.nextHand && t.retryActivity &&
        (t.results?.length ?? 0) >= (t.tournament?.boards ? 1 : 3) &&
        (!t.tournament?.boards || t.tournament.roundSettled)) {
      await this.publishActivity()
      if (t.retryActivity) t.nextHand = Date.now() + 15000
    }
    const previous=new Map<string,number>()
    if(t.tournament?.roundSettled && !t.nextHand) for(const b of t.tournament.boards??[])
      for(const id of b.ids) previous.set(id,b.number)
    // Do not interrupt action clocks, winner announcements or payout recovery.
    let pause=false
    if(!running(t) && (t.players.size || t.tournament || t.resumeAt)){
      const {maintenance}= (await readLaunch(this.launchDB())).status
      pause=!!maintenance?.active
      if(pause && t.tournament && !t.tournament.finishedAt)t.resumeAt=maintenance!.end
      else delete t.resumeAt
      if(pause && !t.tournament && t.players.size)t.drain=true
    }
    const orders = new Map<string, Card[]>()
    const canDeal = !pause && !t.drain && (!t.tournament || prepareTournamentHand(t, orders))
    if (t.tournament?.boards) return this.tournamentRound(canDeal,previous,orders)
    const started = canDeal && !t.nextHand && startHand(t, orders)
    if (started) {
      if(!t.tournament){
        const now=Date.now(), counts=seatHour(t,now)
        counts.capacity+=t.config.maxPlayers
        for(const p of t.players.values())if(!p.waiting && p.holeCards.length){
          counts.occupied++
          if(p.waitingSince!=null){
            counts.dealt++
            counts.waitMs+=Math.max(0,now-p.waitingSince)
            delete p.waitingSince
          }
        }
      }
      await this.captureCards(t, orders)
    }
    await this.save()
    if (started) {
      this.broadcast('game_started', { ...t.game, players: this.players() })
      for (const { ws, info } of this.sockets()) this.privateCards(ws, info.playerId)
    }
    this.announce(t)
    if (!running(t)) {
      await this.flushExits()
      if (t.tournament) {
        const wasFinished = !!t.tournament.finishedAt
        await settleTournament(t, (p, amount) => this.release(p, amount))
        if (!wasFinished && t.tournament.finishedAt)
          this.broadcast('tournament_complete', tournamentView(t))
      } else {
        for (const p of ordered(t)) if (t.drain || (!p.chips && p.holdId)) await this.release(p)
        if(t.drain){delete t.drain;delete t.nextHand;t.game=null;t.seatReservations.clear()}
      }
      await this.save()
    }
    await this.publishTurn()
  }

  private async reconcileClub(){
    const t=this.state,e=t.tournament
    let dirty=false
    for(const id of t.spectators.keys())if(!this.roster.has(id)){ t.spectators.delete(id); dirty=true }
    for(const [seat,res] of t.seatReservations)if(!this.roster.has(res.playerId)){ t.seatReservations.delete(seat); dirty=true }
    if(e?.status==='registering'){
      if(e.waitlist?.some(w=>!this.roster.has(w.id))){
        e.waitlist=e.waitlist.filter(w=>this.roster.has(w.id))
        dirty=true
      }
      if(!this.roster.size){
        e.status='cancelled'
        return this.changed()
      }
      for(const p of ordered(t))if(!this.roster.has(p.id)){
        await this.release(p)
        dirty=true
      }
    }
    // Running tournaments keep their original stacks and normal disconnect clock.
    if(!e){
      const out=ordered(t).filter(p=>!p.leaving && !this.roster.has(p.id))
      for(const p of out)p.disconnectAt=Date.now()
      for(const p of out)if(t.players.has(p.id))await this.leave(p.id)
    }
    if(dirty)await this.changed()
  }

  private async due() {
    const t = this.state,
      now = Date.now()
    let dirty = false
    if (t.tournament?.status === 'registering' && now >= t.tournament.expiresAt) {
      const {maintenance}=(await readLaunch(this.launchDB())).status
      if(maintenance?.active)t.resumeAt=maintenance.end
      else if (t.tournament.startsAt && t.players.size >= (t.tournament.minPlayers ?? 2)) startTournament(t)
      else t.tournament.status = 'cancelled'
      await this.changed()
    } else if(!t.resumeAt) await this.promote()
    for (const board of t.tournament?.boards ?? []) {
      const game = board.game
      if (game?.deadline && game.deadline <= now && game.activePlayerId) {
        const p = t.players.get(game.activePlayerId)!
        await this.action(p.id, p.currentBet === game.currentBet ? 'check' : 'fold', undefined, undefined, true)
      }
    }
    for (const [index, r] of t.seatReservations)
      if (r.expiresAt <= now) {
        t.seatReservations.delete(index)
        this.broadcast('seat_reservation_expired', { seatIndex: index })
        dirty = true
      }
    for (const p of ordered(t)) {
      if ((p.disconnectAt ?? p.idleUntil ?? Infinity) <= now && t.players.has(p.id)) {
        if (t.tournament) {
          // A disconnected entrant still posts blinds and faces the action clock.
          delete p.disconnectAt
          delete p.idleUntil
          dirty = true
        } else await this.leave(p.id)
      }
    }
    const g = t.game
    if (g?.deadline && g.deadline <= now && g.activePlayerId) {
      const p = t.players.get(g.activePlayerId)!
      const action = p.currentBet === g.currentBet ? 'check' : 'fold'
      await this.action(p.id, action, undefined, undefined, true)
    }
    if (t.nextHand && t.nextHand <= now) {
      delete t.nextHand
      if (t.players.size < 2) t.game = null
      dirty = true
    }
    if (dirty) await this.changed()
  }

  async alarm() {
    await this.durableObjectState.blockConcurrencyWhile(async () => {
      try {
        if (!(await this.load())) return
        if(this.state.clubUsage)this.state.clubUsage.alarms++
        await this.due()
        await this.flushExits()
        await this.changed()
      } catch {
        await this.storage().setAlarm(Date.now() + 5000)
        console.warn('Retrying table recovery')
      }
    })
  }

  private readonly bootTime = Date.now()
  private requestCount = 0
  private errorCount = 0
  private elapsed = 0

  private async health() {
    // Read only. Do not use load(), which can replay a pending wallet transfer.
    let saved: GameTableState | undefined
    let keyCount = 0
    let storage = true
    try {
      saved = await this.storage().get<GameTableState>('tableState')
      keyCount = (await this.storage().list({limit:100})).size
    } catch {
      storage = false
    }
    const sockets = this.durableObjectState.getWebSockets()
    const heap = (globalThis as {performance?: {
      memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number }
    }}).performance?.memory
    const memory = !heap || heap.usedJSHeapSize < 0.85 * heap.jsHeapSizeLimit
    const checks = {
      storage, memory, websocket: sockets.every(ws => ws.readyState !== 3),
      gameState: !saved || (saved.config?.id === saved.tableId && (saved.game?.pot ?? 0) >= 0)
    }
    const healthy = Object.values(checks).every(Boolean)
    return Response.json({
      healthy, status: healthy ? 'healthy' : 'unhealthy', checks,
      healthScore: Object.values(checks).filter(Boolean).length * 25,
      instanceId: this.durableObjectState.id.toString(), uptime: Date.now() - this.bootTime,
      storageInfo:{keyCount}, memoryUsage: heap?.usedJSHeapSize ?? null,
      warnings: memory ? [] : ['High memory usage detected'],
      error: storage ? undefined : 'Storage unavailable',
      websocketConnections:sockets.length,
      tableInfo: saved && {tableId:saved.tableId,playerCount:new Map(saved.players).size,isActive:running(saved)},
      metrics: {
        totalRequests:this.requestCount, errorCount:this.errorCount,
        errorRate:this.errorCount/this.requestCount,
        averageResponseTime:this.elapsed / Math.max(1,this.requestCount-1)
      }
    })
  }

  async fetch(request: Request): Promise<Response> {
    const start = Date.now()
    this.requestCount++
    try {
      const response = await this.dispatch(request)
      if (response.status >= 400) this.errorCount++
      return response
    } catch (error) {
      this.errorCount++
      throw error
    } finally {
      this.elapsed += Date.now() - start
    }
  }

  private async dispatch(request: Request) {
    return this.durableObjectState.blockConcurrencyWhile(async () => {
      const path = new URL(request.url).pathname
      if (path === '/health') return this.health()
      // A support read must never replay a journal, advance a timer or
      // disclose private cards, passwords, connection tokens or the deck.
      if (path === '/staff/state' && request.method === 'GET' && !request.headers.has('Upgrade')) {
        const saved = await this.storage().get<GameTableState>('tableState')
        if (!saved) return failure('Table not found',404)
        const t = { ...saved, players: new Map(saved.players) }
        const boards = t.tournament?.boards
        const tables = (boards ?? [undefined]).map(b => {
          const board = boardState(t,b), g = board.game
          return { tableNumber: b?.number ?? 1, players: this.players(board), gameId: g?.gameId,
            pot: g?.pot ?? 0, activePlayerId: g?.activePlayerId, phase: g?.phase,
            deadline: g?.deadline, communityCards: g?.communityCards ?? [] }
        })
        return Response.json({ id: t.tableId, name: t.config.name, updated: t.lastActivity,
          handNumber: t.handNumber, tables, tournament: t.tournament && tournamentView(t) })
      }
      if (path === '/staff/sessions' && request.method === 'POST') {
        const {player,sessions}=await request.json<{player:string;sessions:string[]}>()
        const revoked=new Set(sessions)
        for(const ws of this.durableObjectState.getWebSockets()){
          const info=ws.deserializeAttachment() as Identity
          if(ws.readyState===1 && info?.playerId===player && info.sessionId && revoked.has(info.sessionId))
            this.endSession(ws,false)
        }
        return new Response(null,{status:204})
      }
      if (path === '/staff/disconnect' && request.method === 'POST') {
        const {playerId,expiresAt} = await request.json<{playerId:string;expiresAt:number|null}>()
        for (const ws of this.durableObjectState.getWebSockets()) {
          if (ws.deserializeAttachment()?.playerId === playerId) this.restrict(ws,expiresAt)
        }
        return Response.json({success:true})
      }
      const exists = await this.load()
      if (path === '/create' || path === '/create-tournament') {
        const revision=request.headers.get('X-Community-Revision')
        const season=request.headers.get('X-League-Season')
        if (exists) {
          if((season && this.state.seasonId===season)||(revision && this.state.community && this.roster.has(request.headers.get('X-Creator-ID')!))){
            this.lastOnline=undefined
            await this.publishActivity()
            return Response.json({id:this.state.tableId})
          }
          return failure('Table already created', 409)
        }
        const { config, clubId, handsPerLevel, settings = {} } = await request.json<{
          config: TableConfig; clubId?:string; handsPerLevel?: number; settings?: EventSettings
        }>()
        const event = path === '/create-tournament'
        const creatorId = request.headers.get('X-Creator-ID')
        const blocked=await this.blocked(creatorId??'',event?'tournaments':'newTables')
        if(blocked)return blocked
        // An interrupted reservation without a saved table cannot have accepted entries.
        if(season && settings.startsAt && settings.startsAt<=Date.now()){
          await this.env.DB!.prepare(`UPDATE club_rooms SET closed=? WHERE room=? AND summary IS NULL
            AND room IN (SELECT room FROM league_events WHERE season=?)`).bind(Date.now(),config.id,season).run()
          return failure('Scheduled start has passed',409)
        }
        if (event && (!creatorId || config.gameFormat !== 'tournament' ||
            !validSettings(config.maxPlayers, settings) ||
            !Number.isSafeInteger(handsPerLevel) || !handsPerLevel || handsPerLevel < 1 || handsPerLevel > 100 ||
            config.minBuyIn !== config.maxBuyIn || config.minBuyIn < config.bigBlind ||
            config.bigBlind < 2 || config.minBuyIn > 50000))
          return failure('Invalid tournament configuration')
        if (
          ![
            config.minBuyIn,
            config.maxBuyIn,
            config.smallBlind,
            config.bigBlind,
            config.ante,
          ].every(Number.isSafeInteger) ||
          config.smallBlind > config.bigBlind ||
          config.maxBuyIn < config.minBuyIn ||
          !['texas_holdem', 'omaha'].includes(config.gameType) ||
          !['no_limit', 'pot_limit'].includes(config.bettingStructure) ||
          (!event && !['cash', 'heads_up'].includes(config.gameFormat)) ||
          config.ante
        )
          return failure(
            'Use whole-chip no-limit or pot-limit Hold’em or Omaha High cash games without antes'
          )
        let community:CommunityRoom|undefined
        if(revision){
          if(!creatorId||clubId||season)return failure('Invalid community game',400)
          const access=await reserveCommunity(this.env.DB!,config.id,creatorId,Number(revision),event)
          if(!access)return failure('Game changed or unavailable',409)
          config.isPrivate=true
          community={...access,teams:{},recent:[]}
          const {roles,sides}=await communityRoster(this.env.DB!,config.id,community)
          this.roster=roles
          this.sides=sides
        }
        if(clubId!==undefined){
          const hosted=season && event && settings.startsAt && creatorId
            ? await reserveLeagueRoom(this.env.DB!,clubId,config.id,season,creatorId,settings.startsAt)
            : clubId&&creatorId?await openClubRoom(this.env.DB!,clubId,creatorId,config.id,!!config.password):'forbidden'
          if(hosted==='forbidden')return failure('Club owner or manager required',403,'CLUB_FORBIDDEN')
          if(hosted==='password')return failure('Club games use membership instead of a password',400,'CLUB_PASSWORD_UNSUPPORTED')
          if(hosted==='limit')return failure('Close an open club game first',409,'CLUB_GAME_LIMIT')
          config.isPrivate=true
          this.roster=await clubRoster(this.env.DB!,clubId)
        }
        config.timeBank = Math.min(120, config.timeBank || 30)
        this.state = {
          config,indexedSeats:true,...(community?{community}:{}),
          ...(season?{seasonId:season}:{}),
          ...(clubId?{clubId,clubUsage:{inputs:1,saves:0,socketMessages:0,alarms:0}}:{}),
          tableId: config.id,
          players: new Map(),
          spectators: new Map(),
          seatReservations: new Map(),
          deck: [],
          createdAt: Date.now(),
          lastActivity: Date.now(),
          handNumber: 0,
          buttonPosition: -1,
          buttonPlayerId: null,
          lobbyRevision: 0,
          game: null,
        }
        if (event) {
          this.state.tournament = {
            creatorId: creatorId!, ...(request.headers.has('X-Username') && {creatorUsername:request.headers.get('X-Username')!}), handsPerLevel: handsPerLevel!, initialBlind: config.bigBlind,
            ...settings, expiresAt: settings.startsAt ?? Date.now() + 1800000, status: 'registering', field: [], eliminated: [],
          }
        }
        await this.changed()
        if (event) return Response.json({...tournamentView(this.state),canManage:true})
        return Response.json({
          success: true,
          tableId: config.id,
          config: { ...config, password: undefined, requiresPassword: !!config.password },
          createdAt: this.state.createdAt,
          createdBy: request.headers.get('X-Creator-Username'),
        })
      }
      if (!exists) return failure('Table not found', 404)
      if(path==='/staff/launch' && request.method==='POST'){
        const {status}=await readLaunch(this.launchDB())
        this.broadcast('service_status',status)
        if(status.maintenance?.active && !this.state.tournament && this.state.players.size){
          // Finish a drain already announced to players even if the window
          // closes before the last action clock runs out.
          this.state.drain=true
          await this.save()
        }
        await this.due()
        await this.changed()
        return Response.json({ok:true})
      }
      await this.due()
      const id = request.headers.get('X-Player-ID')!
      const username = request.headers.get('X-Username')!
      const room=this.state
      if(path.startsWith('/match/') && request.method==='POST')return this.matchRoute(path,request,id)
      if(room.clubId||room.community){
        if(path==='/club/refresh')return Response.json({ok:true})
        if(room.clubClosed||!this.roster.has(id))return failure('Table not found',404)
        if(room.tournament?.finishedAt && request.headers.get('Upgrade')==='websocket')return Response.json(
          {success:false,error:'Tournament closed',code:'TOURNAMENT_CLOSED'},
          {status:409,headers:{'X-Poker-Error':'TOURNAMENT_CLOSED'}})
        if(path==='/close'){
          if(!this.manager(id))return failure('Club manager required',403)
          if(room.players.size||room.tournament||room.pending)return failure('Close an empty cash table only',409)
          room.clubClosed=true
          for(const {ws} of this.sockets())ws.close(1000,'Table closed')
          await this.save()
          this.lastOnline=''
          await this.publishActivity()
          return Response.json({closed:true})
        }
      }
      if (request.headers.get('Upgrade') === 'websocket') return this.connect(id, username, request.headers.get('X-Session-ID') ?? undefined,Number(request.headers.get('X-Spectator-Table')??1),request.headers.get('X-Browser-Close')==='1')
      if (path.startsWith('/tournament')) {
        const t = this.state
        const event = t.tournament
        if (!event) return failure('Tournament not found', 404)
        const canManage=t.clubId||t.community?this.manager(id):event.creatorId===id
        const denied=()=>t.clubId?failure('Club owner or manager required',403,'CLUB_FORBIDDEN'):
          failure('Only the creator can manage registration',403,'TOURNAMENT_FORBIDDEN')
        if (path === '/tournament') return Response.json({...tournamentView(t),canManage})
        if (!id || !username) return failure('Missing identity', 401)
        const queue = event.waitlist ??= []
        if (path === '/tournament/registrations') {
          return Response.json({
            ...tournamentView(t),canManage, registeredMe: t.players.has(id),
            waitlistPosition: queue.findIndex(w => w.id === id) + 1,
            ...(canManage ? { waitlist: queue.map(w => w.id), waitlistDetails: queue.map(({id,username})=>({id,username})) } : {}),
          })
        }
        if (event.status !== 'registering') return failure('Registration closed', 409)
        if(['/tournament/waitlist','/tournament/start','/tournament/resume'].includes(path)){
          const blocked=await this.blocked(id,'tournaments')
          if(blocked)return blocked
        }
        if (path === '/tournament/register') {
          const ticketId=request.headers.get('X-Entry-Ticket')??undefined
          if(ticketId&&(t.clubId||t.community||t.config.isPrivate||t.config.minBuyIn!==100))
            return failure('Use a ticket at a public 100-chip tournament',409,'TICKET_INELIGIBLE')
          const result = await this.join(id, username, t.config.minBuyIn, undefined, undefined, true,undefined,ticketId)
          if (!result.ok) return result
        } else if (path === '/tournament/waitlist') {
          if (!tournamentView(t).waitlistOpen ||
              t.players.has(id) || queue.some(w => w.id === id) || queue.length >= t.config.maxPlayers)
            return failure('Waitlist unavailable', 409)
          queue.push({id, username})
          await this.changed()
        } else if (path === '/tournament/unregister' || path === '/tournament/remove') {
          let target = id
          if (path === '/tournament/remove') {
            if(!canManage)return denied()
            target = (await request.json<{playerId: string}>()).playerId
          }
          const index = queue.findIndex(w => w.id === target)
          if (index >= 0) {
            queue.splice(index, 1)
            await this.changed()
          } else {
            const result = await this.leave(target)
            if (!result.ok) return result
          }
        } else {
          if(!canManage)return denied()
          if (path === '/tournament/cancel') event.status = 'cancelled'
          else if (path === '/tournament/pause') event.paused = true
          else if (path === '/tournament/resume') event.paused = false
          else if (path === '/tournament/start') {
            if (event.startsAt || t.community?.away || t.players.size < (event.minPlayers ?? 2)) return failure('Cannot start yet', 409)
            startTournament(t)
          } else return failure('Unknown operation', 404)
          await this.changed()
          await this.promote()
        }
        return Response.json({...tournamentView(t),canManage})
      }
      if (path === '/state') {
        await this.publishActivity()
        await this.publishListing()
        const number = Number(new URL(request.url).searchParams.get('table') ?? 1)
        if (!Number.isInteger(number) || number < 1 || number > (this.state.tournament?.boards?.length ?? 1))
          return failure('Table not found', 404)
        return Response.json(this.view('', number))
      }
      if (path === '/action') {
        if (!id) return failure('Missing identity', 401)
        const body = await request.json<{ action: string; amount?: number }>()
        return this.action(id, body.action, body.amount)
      }
      if (!id) return failure('Missing identity', 401)
      if (path === '/join') {
        const body = await request.json<{ buyIn: number; password?: string }>()
        return this.join(id, username, body.buyIn, body.password)
      }
      if (path === '/leave') return this.leave(id)
      return failure('Not found', 404)
    })
  }

  private players(t = this.state) {
    return ordered(t).map(p => ({
      id: p.id,
      username: p.username,
      position: p.position!.seat,
      seatIndex: p.position!.seat,
      awaitingArrival: !!p.awaitingArrival,
      chips: p.chips,
      chipCount: p.chips,
      currentBet: p.currentBet,
      isFolded: p.isFolded,
      hasActed: p.hasActed,
      isAllIn: !p.chips && !p.isFolded,
      status: p.disconnectAt
        ? PlayerStatus.DISCONNECTED
        : p.waiting
          ? PlayerStatus.WAITING
          : p.status,
      waiting: !!p.waiting,
      timeBank: p.timeBank,
      isButton: t.buttonPlayerId === p.id,
      isDealer: t.buttonPlayerId === p.id,
      isSmallBlind: t.game?.smallBlindId === p.id,
      isBigBlind: t.game?.bigBlindId === p.id,
    }))
  }

  private assigned(id: string) {
    return this.state.tournament?.boards?.find(b => b.ids.includes(id) && this.state.players.has(id))
  }

  private view(id = '', number = 1) {
    const b = this.assigned(id) ?? this.state.tournament?.boards?.[number - 1]
    const t = boardState(this.state, b), g = t.game, players = this.players(t)
    return {
      tableId: t.tableId, clubId:t.clubId,
      ...(t.community?{communityId:t.tableId}:{}),
      ...(t.tournament ? { tournament: tournamentView(this.state), tableNumber: b?.number ?? 1 } : {}),
      config: { ...t.config, password: undefined, requiresPassword: !!t.config.password },
      players,
      playerCount: players.length,
      spectatorCount: t.spectators.size,
      buttonPosition: t.buttonPosition,
      handNumber: t.handNumber,
      isActive: running(t),
      lastActivity: t.lastActivity,
      phase: g?.phase,
      pot: g?.pot ?? 0,
      activePlayerId: g?.activePlayerId,
      gameState: g
        ? { ...g, currentPlayer: g.activePlayerId, players, buttonPosition: t.buttonPosition }
        : null,
      timestamp: Date.now(),
    }
  }

  private seats(t = this.state) {
    return Array.from({ length: t.config.maxPlayers }, (_, seatIndex) => {
      const p = ordered(t).find(p => p.position!.seat === seatIndex)
      const reserved = t.seatReservations.has(seatIndex)
      return {
        seatIndex,
        available: !t.tournament && !p && !reserved,
        reserved,
        playerId: p?.id,
        username: p?.username,
      }
    })
  }

  private sockets() {
    return this.durableObjectState
      .getWebSockets()
      .map(ws => ({ ws, info: ws.deserializeAttachment() as Identity }))
      .filter(({ ws, info }) => info && ws.readyState === 1 && this.authorized(info))
  }

  private authorized(info: Identity) {
    if((this.state.clubId||this.state.community) && !this.roster.has(info.playerId))return false
    const p = this.state.players.get(info.playerId)
    return p
      ? p.socketId === info.socketId || !!p.socketIds?.includes(info.socketId)
      : this.state.spectators.has(info.playerId)
  }

  private send(ws: WebSocket, type: string, payload: object) {
    try {
      ws.send(
        JSON.stringify(
          createWebSocketMessage(type, { ...payload, stateVersion: this.state?.lobbyRevision })
        )
      )
    } catch {
      /* the close handler starts durable recovery */
    }
  }
  private endSession(ws:WebSocket, expired:boolean) {
    this.send(ws,'error',{code:expired?'TOKEN_EXPIRED':'SESSION_REVOKED',
      error:expired?'Session expired':'Sign in again'})
    ws.close(4003,expired?'Session expired':'Session revoked')
  }
  private restrict(ws:WebSocket,expiresAt:number|null) {
    this.send(ws,'account_restricted',{code:'ACCOUNT_RESTRICTED',appealPath:'/api/account/appeal',
      restriction:{type:expiresAt==null?'ban':'suspension',expiresAt}})
    ws.close(4003,'Account restricted')
  }

  private selection(info:Identity) {
    const board=info.tableNumber??1
    return this.assigned(info.playerId)?.number ?? this.state.tournament?.boards?.[board-1]?.number ?? 1
  }

  private broadcast(type: string, payload: object, tableNumber?: number) {
    for (const { ws, info } of this.sockets()) {
      if (tableNumber && this.selection(info) !== tableNumber) continue
      this.send(ws, type, tableNumber ? { ...payload, tableNumber } : payload)
    }
  }
  private privateCards(ws: WebSocket, id: string) {
    const cards = this.state.players.get(id)?.holeCards
    const game = this.assigned(id)?.game ?? this.state.game
    if (cards?.length && game) this.send(ws, 'hole_cards', { cards, gameId: game.gameId })
  }

  private async connect(playerId: string, username: string, sessionId?: string, tableNumber=1,browser=false) {
    const t = this.state,
      p = t.players.get(playerId)
    if (!playerId || !username || p?.leaving) return failure('Invalid player', 403)
    if(!p && tableNumber>(t.tournament?.boards?.length??1))
      return new Response(null,{status:400,headers:{'X-Poker-Error':'INVALID_TABLE_NUMBER'}})
    if (!p && !t.spectators.has(playerId)) {
      if (!t.clubId && !t.community && (t.config.isPrivate || t.config.password)) return failure('Join first', 403)
      t.spectators.set(playerId, { id: playerId, username, joinedAt: Date.now() })
    }
    const pair = new WebSocketPair()
    const ws = pair[1]
    const existing = this.sockets().filter(s => s.info.playerId === playerId)
    if (existing.length >= 4) {
      const message='Too many connections for this seat', code='CONNECTION_LIMIT'
      if(!browser)return Response.json({success:false,error:{code,message,retryAfter:10}},
        {status:429,headers:{'Retry-After':'10'}})
      // A browser cannot inspect a failed handshake. Never register the excess
      // connection as a seat or send any table state to it.
      ws.accept()
      this.send(ws,'error',{error:message,code,retryAfter:10})
      ws.close(4008,message)
      return new Response(null,{status:101,webSocket:pair[0]})
    }
    const socketId = crypto.randomUUID()
    ws.serializeAttachment({ playerId, username, socketId, sessionId,tableNumber })
    this.durableObjectState.acceptWebSocket(ws, ['seat:' + playerId])
    if (p) {
      if(!existing.length){
        const counts=seatHour(t)
        counts.connections++
        if(p.disconnectAt)counts.reconnects++
      }
      p.socketIds = [...existing.map(s => s.info.socketId), socketId]
      p.socketId = socketId
      if(p.awaitingArrival && !running(t)) p.waiting=false
      delete p.awaitingArrival
      delete p.disconnectAt
      delete p.idleUntil
      p.status = PlayerStatus.ACTIVE
    }
    this.send(ws, 'connection_established', { playerId, tableId: t.tableId })
    this.privateCards(ws, playerId)
    await this.changed()
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // Our compatibility date requires a reciprocal close. A 1006 has no
    // close frame, and reserved codes must never be put on the wire.
    if (code !== 1006 && ws.readyState !== 3) {
      try {
        if (code >= 1000 && code < 5000 && ![1004, 1005, 1015].includes(code)) {
          ws.close(code, reason)
        } else ws.close()
      } catch { /* transport already gone */ }
    }
    await this.detachSocket(ws)
  }

  async webSocketError(ws: WebSocket) {
    // A transport error is not a normal client departure. Never send the
    // runtime exception (which can contain private request details).
    if (ws.readyState === 1) {
      try { ws.close(4011, 'Table transport error') } catch { /* already gone */ }
    }
    await this.detachSocket(ws)
  }

  private async detachSocket(ws: WebSocket) {
    await this.durableObjectState.blockConcurrencyWhile(async () => {
      const info = ws.deserializeAttachment() as Identity
      if (!info || !(await this.load(info.socketId))) return
      const t = this.state,
        p = t.players.get(info.playerId)
      // Error and close may both fire, even after another device reconnects.
      // Ignore expired attachments without extending grace or dropping a replacement.
      if (p && p.socketId !== info.socketId && !p.socketIds?.includes(info.socketId)) return
      if (!p && !t.spectators.has(info.playerId)) return
      const remaining = this.sockets().filter(s =>
        s.info.playerId === info.playerId && s.info.socketId !== info.socketId)
      if (remaining.length) {
        if (p) {
          p.socketIds = remaining.map(s => s.info.socketId)
          p.socketId = remaining[0]!.info.socketId
          await this.save()
        }
        return
      }
      if (p && !p.leaving) {
        seatHour(t).disconnects++
        delete p.socketIds
        delete p.socketId
        p.disconnectAt = Date.now() + grace
        this.broadcast('player_state_transition', {
          playerId: p.id,
          from: 'player',
          to: 'disconnected',
          reason: 'socket_closed',
        })
      } else if (!p) t.spectators.delete(info.playerId)
      await this.changed()
    })
  }

  async webSocketMessage(ws: WebSocket, message: string) {
    const receivedAt=Date.now()
    const rejectFrame=(code:number, reason:string)=>{
      if(this.env.ENVIRONMENT==='staging')
        this.send(ws,'policy_close',{code,receivedAt,closingAt:Date.now()})
      ws.close(code,reason)
    }
    if(typeof message!=='string'||message.length>8192||new TextEncoder().encode(message).length>8192)
      return rejectFrame(1009,'Message too large')
    await this.durableObjectState.blockConcurrencyWhile(async () => {
      const info = ws.deserializeAttachment() as Identity
      if (!info) return ws.close(1008,'Seat expired')
      const now=Date.now()
      if(!info.windowStart || now-info.windowStart>=10000) {
        info.windowStart=now
        info.messages=0
        info.syncs=0
        info.chats=0
      }
      info.messages=(info.messages ?? 0)+1
      if(info.messages>60)return rejectFrame(1008,'Message rate exceeded')
      let event
      try {
        event = JSON.parse(message)
      } catch {
        ws.serializeAttachment(info)
        if(await this.load()) this.send(ws,'error',{error:'Invalid JSON'})
        return
      }
      const sync=event?.type==='request_state_sync'||event?.type==='sync_state'||event?.type==='spectator_briefing'
      if (sync) {
        info.syncs=(info.syncs??0)+1
        if(info.syncs>10)return rejectFrame(1008,'Sync rate exceeded')
      }
      ws.serializeAttachment(info)
      if (!(await this.load())) return
      await this.due()
      if(this.state.clubUsage)this.state.clubUsage.socketMessages++
      if (!this.authorized(info)) return ws.close(1008, 'Seat expired')
      const { playerId: id, username } = info
      const t = this.state
      const checkingAt = Date.now()
      // Recheck existing connections even when the presence index missed
      // a tab. Reject restricted inputs before any player action or chat.
      if (this.env.DB) {
        const restriction = await this.env.DB.prepare(`SELECT
          CASE WHEN ? IS NOT NULL AND s.id IS NULL THEN 'REVOKED'
          WHEN s.expires_at<=datetime('now') THEN 'EXPIRED'
          ELSE m.type END AS type,m.expires_at expiresAt FROM (SELECT 1)
          LEFT JOIN sessions s ON s.id=? AND s.player_id=?
          LEFT JOIN account_restrictions m ON m.player_id=? AND m.status='ACTIVE'
          AND (m.expires_at IS NULL OR m.expires_at>?) AND (m.type='BAN' OR (m.type='MUTE' AND ?=1))
          ORDER BY m.type,m.expires_at IS NULL DESC,m.expires_at DESC LIMIT 1`)
          .bind(info.sessionId??null,info.sessionId??null,id,id,Date.now(), Number(event?.type === 'chat_message')).first<{type:string;expiresAt:number|null}>()
        if (restriction?.type === 'EXPIRED' || restriction?.type === 'REVOKED')
          return this.endSession(ws,restriction.type==='EXPIRED')
        if (restriction?.type === 'BAN') return this.restrict(ws,restriction.expiresAt)
        if (restriction?.type === 'MUTE') return this.send(ws,'error',{error:'Chat muted',code:'CHAT_MUTED',expiresAt:restriction.expiresAt})
      }
      const data = event?.payload ?? {}
      // Never select a seat, sender or private cards from a client-supplied user ID.
      if (data.playerId && data.playerId !== id)
        return this.send(ws, 'error', { error: 'Identity mismatch' })
      let result: Response
      switch (event?.type) {
        case 'player_action':
          if ((data.expectedVersion !== undefined && data.expectedVersion !== t.lobbyRevision) ||
              (data.expectedGameId !== undefined && data.expectedGameId !== (this.assigned(id)?.game ?? t.game)?.gameId))
            return this.send(ws,'error',{error:'Stale action',code:'RESYNC_REQUIRED'})
          result = await this.action(id, data.action, data.amount, ws)
          break
        case 'join_table':
        case 'sit_down':
          result = await this.join(
            id,
            username,
            data.buyIn ?? data.chipCount,
            data.password,
            data.seatIndex
          )
          if (result.ok) return this.send(ws, 'join_table_success', await result.json<object>())
          break
        case 'stand_up':
        case 'leave_table':
          result = await this.leave(id, event.type === 'stand_up')
          if (result.ok) return this.send(ws, event.type + '_success', await result.json<object>())
          break
        case 'heartbeat':
          return this.send(ws, 'heartbeat_ack', { timestamp: Date.now() })
        case 'sync_state':
        case 'request_state_sync': {
          // A fresh connection always gets its own full snapshot and private
          // cards. Only the same socket can confirm an unchanged snapshot.
          const profile = this.env.ENVIRONMENT === 'staging' && data.profile === true
            ? { queueMs: now - receivedAt, loadMs: checkingAt - now, sessionMs: Date.now() - checkingAt }
            : undefined
          if (data.compact === true && info.synced !== undefined &&
              info.synced === t.lobbyRevision && data.knownVersion === t.lobbyRevision)
            return this.send(ws,'state_sync_response',{currentVersion:t.lobbyRevision,
              profile, syncResult:{type:'unchanged'}})
          if (info.synced !== t.lobbyRevision) {
            info.synced=t.lobbyRevision
            ws.serializeAttachment(info)
          }
          const view = this.view(id,this.selection(info))
          this.privateCards(ws, id)
          this.send(ws, 'seat_availability_bulk', { seats: this.seats(boardState(t, t.tournament?.boards?.[this.selection(info)-1])) })
          return this.send(ws, 'state_sync_response', {
            tableState: view,
            profile,
            isPlayer: t.players.has(id),
            isSpectator: t.spectators.has(id),
            currentVersion: t.lobbyRevision,
            syncResult: data.compact === true ? {type:'full'} : { type: 'full', snapshot: view },
            playerData: view.players.find(p => p.id === id),
          })
        }
        case 'chat_message':
          if (typeof data.message === 'string' && data.message.length <= 200) {
            info.chats=(info.chats??0)+1
            ws.serializeAttachment(info)
            if(info.chats>5)return this.send(ws,'error',{error:'Chat blocked',code:'CHAT_RATE_LIMITED',
              retryAfter:Math.max(1,Math.ceil((info.windowStart+10000-now)/1000))})
            const blocked=await this.blocked(id,'chat')
            if(blocked)return this.send(ws,'error',await blocked.json<object>())
            if(!chatAllowed(data.message))return this.send(ws,'error',{error:'Chat blocked',code:'CHAT_FILTERED'})
            if(!t.players.has(id) && (running(t) || t.tournament?.status==='running'))
              return this.send(ws,'error',{error:'Chat blocked',code:'SPECTATOR_CHAT_DISABLED'})
            this.broadcast('chat_message', {
              playerId: id,
              username,
              message: data.message,
              timestamp: Date.now(),
            }, t.tournament?.boards ? this.selection(info) : undefined)
          }
          return
        case 'spectator_briefing': {
          if(!t.community||t.players.has(id))return this.send(ws,'error',{code:'SPECTATOR_REQUIRED'})
          // Never forward a player record, action log, hand object or deck.
          return this.send(ws,'spectator_briefing',{tableId:t.tableId,tableNumber:this.selection(info),
            recent:t.community.recent,standings:standings(t),
            boards:(t.tournament?.boards?.length?t.tournament.boards:[undefined]).map(b=>{
              const view=boardState(t,b)
              return {tableNumber:b?.number??1,pot:view.game?.pot??0,phase:view.game?.phase,
                seats:ordered(view).map(p=>({id:p.id,username:p.username,chips:p.chips,seat:p.position?.seat}))}
            })})
        }
        case 'spectate_table':
          if (t.players.has(id)) return this.send(ws, 'error', { error: 'Stand up first' })
          if(data.tableNumber!==undefined){
            if(!Number.isInteger(data.tableNumber) || data.tableNumber<1 || data.tableNumber>(t.tournament?.boards?.length??1))
              return this.send(ws,'error',{error:'Unknown board',code:'INVALID_TABLE_NUMBER'})
            info.tableNumber=data.tableNumber
            delete info.synced
            ws.serializeAttachment(info)
          }
          return this.send(ws, 'spectator_joined', { tableState: this.view(id,this.selection(info)), tableId: t.tableId })
        case 'leave_spectator':
          if (!t.players.has(id)) ws.close(1000)
          return
        case 'reserve_seat': {
          if(t.community&&this.roster.get(id)==='viewer')return this.send(ws,'error',{success:false,error:'Watch only',code:'SPECTATOR_ONLY'})
          const blocked=await this.blocked(id,undefined,true)
          if(blocked)return this.send(ws,'error',await blocked.json<object>())
          const seatIndex = data.seatIndex
          if (
            t.players.has(id) ||
            !Number.isInteger(seatIndex) ||
            !this.seats()[seatIndex]?.available
          )
            return this.send(ws, 'seat_unavailable', { seatIndex })
          const gate=await this.matchGate(id)
          if(gate)return this.send(ws,'seat_unavailable',{seatIndex,code:'SEAT_HELD'})
          for (const [i, r] of t.seatReservations)
            if (r.playerId === id) t.seatReservations.delete(i)
          const reservation = {
            seatIndex,
            playerId: id,
            username,
            reservedAt: Date.now(),
            expiresAt: Date.now() + 60000,
          }
          t.seatReservations.set(seatIndex, reservation)
          await this.save()
          await this.publishListing()
          this.broadcast('seat_reservation_update', { ...reservation, reserved: true })
          return this.send(ws, 'seat_reserved', { reservation, seatIndex, expiresIn: 60 })
        }
        default:
          return this.send(ws, 'error', { error: 'Unknown message' })
      }
      if (!result.ok) this.send(ws, 'error', await result.json<object>())
    })
  }
}
