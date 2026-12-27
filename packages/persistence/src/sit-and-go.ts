import type { GameTableState, GameTablePlayer } from './game-table-do'
import { ordered, running } from './cash-engine'

export interface SitAndGo {
  creatorId: string
  status: 'registering' | 'running' | 'settling' | 'completed' | 'cancelled'
  expiresAt: number
  handsPerLevel: number
  initialBlind: number
  field: string[]
  eliminated: string[]
  winnerId?: string
  finishedAt?: number
}

export function tournamentView(t: GameTableState) {
  const e = t.tournament!
  const entrants = e.field.length ? e.field : [...t.players.keys()]
  const buyIn = t.config.minBuyIn
  return {
    id: t.tableId, tableId: t.tableId, name: t.config.name, status: e.status,
    creatorId: e.creatorId, gameType: t.config.gameType, bettingStructure: t.config.bettingStructure,
    buyIn, maxPlayers: t.config.maxPlayers, registered: entrants.length, entrants,
    prizePool: entrants.length * buyIn, payout: 'winner_take_all',
    createdAt: t.createdAt, registrationClosesAt: e.expiresAt, finishedAt: e.finishedAt,
    level: 1 + Math.floor(Math.max(0, t.handNumber - 1) / e.handsPerLevel),
    handsPerLevel: e.handsPerLevel, bigBlind: t.config.bigBlind, smallBlind: t.config.smallBlind,
    handNumber: t.handNumber, eliminated: e.eliminated, winnerId: e.winnerId,
    revision: t.lobbyRevision, updatedAt: t.lastActivity,
  }
}

// Stacks represent reserved play chips one for one. Blinds change between hands.
export function prepareTournamentHand(t: GameTableState) {
  const e = t.tournament!
  if (e.status === 'registering' && t.players.size === t.config.maxPlayers) {
    e.status = 'running'
    e.field = ordered(t).map(p => p.id)
  }
  if (e.status !== 'running' || running(t) || t.nextHand) return false
  const level = Math.floor(t.handNumber / e.handsPerLevel)
  const pool = e.field.length * t.config.minBuyIn
  t.config.bigBlind = Math.min(pool, e.initialBlind * 2 ** Math.min(level, 30))
  t.config.smallBlind = Math.max(1, Math.floor(t.config.bigBlind / 2))
  return true
}

// Retain the winner until the last wallet receipt is durable. The table
// alarm resumes any unfinished releases after an eviction or lost response.
export async function settleTournament(t: GameTableState, release: (p: GameTablePlayer) => Promise<void>) {
  const e = t.tournament!
  if (e.status === 'running') {
    const survivors = ordered(t).filter(p => p.chips > 0)
    if (survivors.reduce((sum, p) => sum + p.chips, 0) !== e.field.length * t.config.minBuyIn)
      throw Error('Tournament stack total does not match the prize pool')
    for (const p of ordered(t)) {
      if (p.chips === 0) {
        if (!e.eliminated.includes(p.id)) e.eliminated.push(p.id)
        await release(p)
      }
    }
    if (survivors.length === 1) {
      e.winnerId = survivors[0]!.id
      e.status = 'settling'
      delete t.nextHand
    }
  }
  if (e.status === 'settling' || e.status === 'cancelled') {
    for (const p of ordered(t)) await release(p)
    if (e.status === 'settling') e.status = 'completed'
    e.finishedAt ??= Date.now()
  }
}
