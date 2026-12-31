import { standings } from './community-room'
import type { GameTableState, GameTablePlayer } from './game-table-do'
import { ordered, running, startHand } from './cash-engine'

export interface EventSettings {
  seatsPerTable?: number
  minPlayers?: number
  startsAt?: number
  prizePercentages?: number[]
}

type Board = Pick<GameTableState, 'game' | 'deck' | 'buttonPosition' | 'buttonPlayerId' | 'actions' | 'actionsTruncated'> & {
  ids: string[]
  number: number
}

export interface SitAndGo extends EventSettings {
  creatorId: string
  creatorUsername?: string
  status: 'registering' | 'running' | 'settling' | 'completed' | 'cancelled'
  expiresAt: number
  handsPerLevel: number
  initialBlind: number
  field: string[]
  names?: Record<string,string>
  eliminated: string[]
  paused?: boolean
  waitlist?: { id: string; username: string }[]
  boards?: Board[]
  roundSettled?: boolean
  recorded?: number
  stacks?: Record<string, number>
  finishes?: { playerId: string; place: number; prize: number }[]
  winnerId?: string
  finishedAt?: number
}

export function validSettings(max: number, settings: EventSettings) {
  const { seatsPerTable = 9, minPlayers = 2, prizePercentages = [100], startsAt } = settings
  return [max, seatsPerTable, minPlayers].every(Number.isSafeInteger) &&
    seatsPerTable >= 3 && seatsPerTable <= 9 && max <= 4 * seatsPerTable &&
    minPlayers >= 2 && minPlayers <= max &&
    (startsAt === undefined || (Number.isSafeInteger(startsAt) && startsAt > Date.now() &&
      startsAt <= Date.now() + 30 * 86400000)) &&
    Array.isArray(prizePercentages) && prizePercentages.length <= minPlayers &&
    prizePercentages.every((v, i) => Number.isInteger(v) && v > 0 && (!i || v <= prizePercentages[i-1]!)) &&
    prizePercentages.reduce((sum, n) => sum + n, 0) === 100
}

function prizes(e: SitAndGo, pool: number) {
  const amounts = (e.prizePercentages ?? [100]).map(n => Math.floor(pool * n / 100))
  amounts[0]! += pool - amounts.reduce((sum, n) => sum + n, 0)
  return amounts
}

export function tournamentView(t: GameTableState) {
  const e = t.tournament!
  const entrants = e.field.length ? e.field : [...t.players.keys()]
  const username = (id:string) => e.names?.[id] ?? t.players.get(id)?.username
  const buyIn = t.config.minBuyIn
  const pool = entrants.length * buyIn
  const prizePercentages = e.prizePercentages ?? [100]
  const open = e.status === 'registering' && !e.paused && Date.now() < e.expiresAt
  return {
    ...(t.community?{communityId:t.tableId,standings:standings(t)}:{}),
    id: t.tableId, tableId: t.tableId, clubId:t.clubId, seasonId:t.seasonId, name: t.config.name, status: e.status,
    creatorId: e.creatorId, creatorUsername:e.creatorUsername ?? username(e.creatorId), gameType: t.config.gameType, bettingStructure: t.config.bettingStructure,
    buyIn, maxPlayers: t.config.maxPlayers, registered: entrants.length, entrants,
    entrantDetails: entrants.map(id=>({id,username:username(id),...(t.community?{teamId:t.community.teams[id]}:{})})),
    minPlayers: e.minPlayers ?? 2, seatsPerTable: e.seatsPerTable ?? 9,
    startsAt: e.startsAt, paused: !!e.paused, registrationOpen: open && entrants.length < t.config.maxPlayers,
    waitlistOpen: open && !!e.startsAt && entrants.length===t.config.maxPlayers && (e.waitlist?.length??0)<t.config.maxPlayers,
    waitlisted: e.waitlist?.length ?? 0,
    prizePool: pool, payout: prizePercentages.length === 1 ? 'winner_take_all' : 'percentage',
    prizePercentages, prizes: prizes(e, pool), finishes: (e.finishes ?? []).map(f=>({...f,username:username(f.playerId)})).sort((a,b) => a.place-b.place),
    tables: e.status !== 'running' ? [] : e.boards?.map(b => ({
      tableNumber: b.number, playerIds: b.ids.filter(id => t.players.has(id)), gameId: b.game?.gameId,
    })) ?? [{ tableNumber: 1, playerIds: [...t.players.keys()], gameId: t.game?.gameId }],
    createdAt: t.createdAt, registrationClosesAt: e.expiresAt, finishedAt: e.finishedAt,
    level: 1 + Math.floor(Math.max(0, t.handNumber - 1) / e.handsPerLevel),
    handsPerLevel: e.handsPerLevel, bigBlind: t.config.bigBlind, smallBlind: t.config.smallBlind,
    handNumber: t.handNumber, eliminated: e.eliminated, winnerId: e.winnerId,
    revision: t.lobbyRevision, updatedAt: t.lastActivity,
  }
}

export function startTournament(t: GameTableState) {
  const e = t.tournament!
  e.waitlist = []
  e.paused = false
  e.status = 'running'
  e.field = ordered(t).map(p => p.id)
  e.names = Object.fromEntries(ordered(t).map(p=>[p.id,p.username]))
  if (e.field.length > (e.seatsPerTable ?? 9)) e.boards = []
}

// Only the active board is passed to the poker engine. Seats share the
// tournament's canonical player objects and keep their original wallet holds.
export function boardState(t: GameTableState, b?: Board): GameTableState {
  if (!b) return t
  const players = new Map(b.ids.filter(id => t.players.has(id)).map(id => [id, t.players.get(id)!]))
  const state = { ...t, ...b, players, config: { ...t.config, maxPlayers: t.tournament!.seatsPerTable ?? 9 } }
  delete state.nextHand
  return state
}

export function saveBoard(b: Board, state: GameTableState) {
  b.game = state.game
  b.deck = state.deck
  b.buttonPlayerId = state.buttonPlayerId
  b.buttonPosition = state.buttonPosition
  b.actions = state.actions ?? []
  b.actionsTruncated = !!state.actionsTruncated
}

// Hand-for-hand play. Never move a seat or increase the blinds while another
// board is live. Fill vacancies from broken tables, then balance to within one.
function dealRound(t: GameTableState, orders?: Map<string, GameTableState['deck']>) {
  const e = t.tournament!
  const count = Math.ceil(t.players.size / (e.seatsPerTable ?? 9))
  const boards = e.boards!
  const unseated = [...t.players.keys()].filter(id => !boards.slice(0, count).some(b => b.ids.includes(id)))
  boards.length = Math.min(boards.length, count)
  while (boards.length < count) boards.push({
    number: boards.length + 1, ids: [], game: null, deck: [], buttonPosition: -1, buttonPlayerId: null,
  })
  // Give extra seats to the fullest retained boards. An already balanced
  // round must not trigger a move just because board one lost a player.
  const survivors = (b:Board) => b.ids.filter(id=>t.players.has(id)).length
  const larger = new Set([...boards].sort((a,b)=>survivors(b)-survivors(a) || a.number-b.number)
    .slice(0,t.players.size % count))
  const targetSize = (b: Board) => Math.floor(t.players.size / count) + Number(larger.has(b))
  for (const b of boards) {
    const old = b.ids
    b.ids = old.filter(id => t.players.has(id))
    const target = targetSize(b)
    if (b.ids.length > target) unseated.push(...b.ids.splice(target))
    // Advance past the old button even if its owner busted.
    b.buttonPosition = old.slice(0, b.buttonPosition + 1).filter(id => b.ids.includes(id)).length - 1
  }
  for (const b of boards) {
    const target = targetSize(b)
    while (b.ids.length < target) b.ids.push(unseated.shift()!)
    b.ids.forEach((id, seat) => { t.players.get(id)!.position!.seat = seat })
    const board = boardState(t, b)
    if (!startHand(board, orders)) throw Error('Unable to deal tournament round')
    saveBoard(b, board)
  }
  t.handNumber++
  e.roundSettled = false
}

export function prepareTournamentHand(t: GameTableState, orders?: Map<string, GameTableState['deck']>) {
  const e = t.tournament!
  if (e.status === 'registering' && !e.startsAt && !e.paused && t.players.size === t.config.maxPlayers)
    startTournament(t)
  if (e.status !== 'running' || running(t) || t.nextHand || (e.boards?.length && !e.roundSettled)) return false
  const level = Math.floor(t.handNumber / e.handsPerLevel)
  const pool = e.field.length * t.config.minBuyIn
  t.config.bigBlind = Math.min(pool, e.initialBlind * 2 ** Math.min(level, 30))
  t.config.smallBlind = Math.max(1, Math.floor(t.config.bigBlind / 2))
  e.stacks = Object.fromEntries(ordered(t).map(p => [p.id,p.chips]))
  if (e.boards) dealRound(t, orders)
  return true
}

// Compute all places before the first wallet RPC. Resuming a half-settled
// round must not re-rank the remaining players or change their payouts.
export async function settleTournament(t: GameTableState, release: (p: GameTablePlayer, amount: number) => Promise<void>) {
  const e = t.tournament!
  const pool = e.field.length * t.config.minBuyIn
  const amounts = prizes(e, pool)
  const finishes = e.finishes ??= []
  if (e.status === 'running') {
    const survivors = ordered(t).filter(p => p.chips > 0)
    if (survivors.reduce((sum, p) => sum + p.chips, 0) !== pool)
      throw Error('Tournament stack total does not match the prize pool')
    const stack = (id: string) => e.stacks?.[id] ?? 0
    const out = e.field.filter(id => t.players.get(id)?.chips === 0 && !e.eliminated.includes(id))
      .sort((a,b) => stack(a) - stack(b))
    while (out.length) {
      const tied = out.splice(0, out.filter(id => stack(id) === stack(out[0]!)).length)
      const end = e.field.length - e.eliminated.length
      const place = end - tied.length + 1
      const total = amounts.slice(place - 1, end).reduce((sum,n) => sum+n, 0)
      tied.forEach((playerId, i) => finishes.push({
        playerId, place, prize: Math.floor(total / tied.length) + Number(i < total % tied.length),
      }))
      e.eliminated.push(...tied)
    }
    for (const p of ordered(t)) if (!p.chips) await release(p, finishes.find(f => f.playerId === p.id)!.prize)
    if (survivors.length === 1) {
      e.winnerId = survivors[0]!.id
      finishes.push({playerId: e.winnerId, place: 1, prize: amounts[0]!})
      e.status = 'settling'
      delete t.nextHand
    }
  }
  if (e.status === 'settling' || e.status === 'cancelled') {
    e.waitlist = []
    for (const p of ordered(t)) await release(p, e.status === 'cancelled' ? p.chips : amounts[0]!)
    if (e.status === 'settling') e.status = 'completed'
    e.finishedAt ??= Date.now()
    delete e.boards
    delete e.stacks
  }
}
