import { GamePhase, type Card, type GameState } from '@primo-poker/shared'
import { DeckManager, Hand } from '@primo-poker/core'
import type { GameTablePlayer as Seat, GameTableState as Table } from './game-table-do'

export interface Pot {
  amount: number
  eligible: string[]
  awards?: { playerId: string; amount: number }[]
}
export type CashGame = GameState & {
  contributions: Record<string, number>
  pots: Pot[]
  refunds?: { playerId: string; amount: number }[]
  winners?: { playerId: string; amount: number }[]
  deadline?: number
  legacyPot?: number
  seats?: { id: string; username: string; seat: number; openingStack?: number }[]
  blindPosts?: { playerId: string; type: 'small_blind' | 'big_blind'; amount: number }[]
  dealCommitment?: string
  announced?: boolean
  flopPlayers?: number
}

export function ordered(t: Table) {
  return [...t.players.values()].sort((a, b) => a.position!.seat - b.position!.seat)
}
function after(players: Seat[], seat: number) {
  return players.find(p => p.position!.seat > seat) ?? players[0]!
}
export const playing = (p: Seat) => !p.waiting && !p.isFolded
export const running = (t: Table) => !!t.game && t.game.phase !== GamePhase.FINISHED

function commit(g: CashGame, p: Seat, chips: number) {
  p.chips -= chips
  p.currentBet += chips
  g.contributions[p.id] = (g.contributions[p.id] ?? 0) + chips
  g.pot += chips
}

// Each live contribution cap ends a pot. Folded chips count toward the
// matching layers but never grant eligibility. A lone excess is returned.
export function splitPots(paid: Record<string, number>, live: string[]): Pot[] {
  const levels = [...new Set(live.map(id => paid[id] ?? 0))].sort((a, b) => a - b)
  const pots: Pot[] = []
  let bottom = 0
  for (const cap of levels) {
    const amount = Object.values(paid).reduce(
      (n, v) => n + Math.max(0, Math.min(v, cap) - bottom),
      0
    )
    if (amount) pots.push({ amount, eligible: live.filter(id => paid[id]! >= cap) })
    bottom = cap
  }
  const dead = Object.values(paid).reduce((n, v) => n + Math.max(0, v - bottom), 0)
  if (dead && pots.length) pots[pots.length - 1]!.amount += dead
  else if (dead) pots.push({ amount: dead, eligible: live })
  return pots
}

function updatePots(g: CashGame, live: Seat[], final = false) {
  const paid = { ...g.contributions }
  if (!final) {
    const [largest, second] = Object.entries(paid).sort((a, b) => b[1] - a[1])
    if (largest && second && largest[1] > second[1]) paid[largest[0]] = second[1]
  }
  g.pots = splitPots(paid, live.map(p => p.id))
  if (!final) {
    // Only all-in stacks cap eligibility during betting. A blind or an
    // unanswered raise does not create a new pot. Keep uncalled chips in
    // the headline pot until action closes and the excess is returned.
    const layers: Pot[] = []
    for (const layer of g.pots) {
      const eligible = live.filter(p => p.chips > 0 || layer.eligible.includes(p.id))
        .map(p => p.id)
      const last = layers[layers.length - 1]
      if (last && (last.eligible.length === eligible.length || eligible.length < 2)) {
        last.amount += layer.amount
      } else layers.push({ amount: layer.amount, eligible })
    }
    g.pots = layers
  }
  if (g.legacyPot) g.pots.unshift({ amount: g.legacyPot, eligible: live.map(p => p.id) })
  g.sidePots = g.pots.slice(1).map(p => p.amount)
}

// Omaha High requires exactly two private cards and three board cards.
export function rankHand(hole: Card[], board: Card[]) {
  if (hole.length === 2) return Hand.evaluate([...hole, ...board])
  if (hole.length !== 4 || board.length !== 5) throw Error('Incomplete Omaha hand')
  let best: ReturnType<typeof Hand.evaluate> | undefined
  for (let i = 0; i < 4; i++)
    for (let j = i + 1; j < 4; j++)
      for (let a = 0; a < 5; a++)
        for (let b = a + 1; b < 5; b++) {
          const hand = Hand.evaluate([
            hole[i]!,
            hole[j]!,
            ...board.filter((_, k) => k !== a && k !== b),
          ])
          if (!best || Hand.compareHands(hand, best) < 0) best = hand
        }
  return best!
}

// This projection is only sent to connected table clients at hand completion.
export function showdownCards(t: Table) {
  if (t.game?.phase !== GamePhase.FINISHED || t.game.communityCards.length !== 5) return []
  const live = ordered(t).filter(
    p => playing(p) && p.holeCards.length === (t.config.gameType === 'omaha' ? 4 : 2)
  )
  return live.length < 2 ? [] : live.map(p => ({ playerId: p.id, cards: p.holeCards }))
}

export function settle(t: Table) {
  const g = t.game!
  if (g.phase === GamePhase.FINISHED) return
  const live = ordered(t).filter(playing)
  if (!live.length) throw Error('Empty showdown')
  // Return the uncalled portion separately. A player who loses every
  // contested pot must not be reported as a winner for getting change.
  g.refunds = []
  // Folded bets still match the winner up to the second-largest contribution.
  const [top, second] = Object.entries(g.contributions).sort((a, b) => b[1] - a[1])
  if (top && second && top[1] > second[1] && live.some(p => p.id === top[0])) {
    const amount = top[1] - second[1]
    g.refunds.push({ playerId: top[0], amount })
    g.contributions[top[0]] = second[1]
    t.players.get(top[0])!.chips += amount
    g.pot -= amount
  }
  updatePots(g, live, true)
  const rankings = new Map(
    live.length > 1 ? live.map(p => [p.id, rankHand(p.holeCards, g.communityCards)] as const) : []
  )
  const payouts = new Map<string, number>()
  // Break odd-chip ties clockwise starting left of the dealer.
  const clockwise = [
    ...live.filter(p => p.position!.seat > t.buttonPosition),
    ...live.filter(p => p.position!.seat <= t.buttonPosition),
  ]
  for (const pot of g.pots) {
    const eligible = clockwise.filter(p => pot.eligible.includes(p.id))
    const compare = (a: Seat, b: Seat) =>
      Hand.compareHands(rankings.get(a.id)!, rankings.get(b.id)!)
    const best = eligible.slice().sort(compare)[0]!
    const winners = eligible.filter(p => p === best || compare(p, best) === 0)
    pot.awards = winners.map((p, i) => {
      const amount =
        Math.floor(pot.amount / winners.length) + Number(i < pot.amount % winners.length)
      payouts.set(p.id, (payouts.get(p.id) ?? 0) + amount)
      return { playerId: p.id, amount }
    })
  }
  if ([...payouts.values()].reduce((n, v) => n + v, 0) !== g.pot) throw Error('Unbalanced payout')
  g.winners = Array.from(payouts, ([playerId, amount]) => ({ playerId, amount }))
  for (const p of t.players.values()) {
    p.chips += payouts.get(p.id) ?? 0
    p.currentBet = 0
  }
  g.pot = g.currentBet = 0
  g.phase = GamePhase.FINISHED
  delete g.activePlayerId
  delete g.deadline
  t.nextHand = Date.now() + 3500
}

function street(t: Table) {
  const g = t.game!
  t.deck.pop() // burn
  const flop = g.phase === GamePhase.PRE_FLOP
  if (flop) g.flopPlayers = ordered(t).filter(playing).length
  g.phase = flop ? GamePhase.FLOP : g.phase === GamePhase.FLOP ? GamePhase.TURN : GamePhase.RIVER
  for (let i = 0; i < (flop ? 3 : 1); i++) g.communityCards.push(t.deck.pop()!)
  for (const p of t.players.values()) {
    p.currentBet = 0
    p.hasActed = false
  }
  g.currentBet = 0
  g.minRaise = t.config.bigBlind
}

function advance(t: Table, seat: number) {
  const g = t.game!
  const live = ordered(t).filter(playing)
  if (live.length === 1) return settle(t)
  updatePots(g, live)
  const funded = live.filter(p => p.chips > 0)
  while (true) {
    // A lone player with chips only acts to respond to an outstanding bet.
    if (funded.length < 2) g.currentBet = Math.max(...live.map(p => p.currentBet))
    const due = funded.filter(
      p => p.currentBet < g.currentBet || (!p.hasActed && funded.length > 1)
    )
    if (due.length) {
      const actor = after(due, seat)
      if (actor.id !== g.activePlayerId || !g.deadline) {
        g.deadline = Date.now() + Math.max(1, Math.min(120, t.config.timeBank || 30)) * 1000
      }
      g.activePlayerId = actor.id
      return
    }
    if (g.phase === GamePhase.RIVER) return settle(t)
    street(t)
    seat = t.buttonPosition
    delete g.deadline
  }
}

export function startHand(t: Table, orders?: Map<string, Card[]>) {
  if (running(t)) return false
  delete t.nextHand
  const players = ordered(t).filter(p => (!!t.tournament || (!p.disconnectAt && !p.awaitingArrival)) && !p.leaving && p.chips > 0)
  if (players.length < 2 || players.some(p => !p.holdId)) return false
  const dealer = after(players, t.buttonPosition)
  t.buttonPosition = dealer.position!.seat
  t.buttonPlayerId = dealer.id
  const sb = players.length === 2 ? dealer : after(players, t.buttonPosition)
  const bb = after(players, sb.position!.seat)
  t.deck = new DeckManager().cards
  const gameId = crypto.randomUUID()
  orders?.set(gameId, t.deck.slice().reverse())
  for (const p of ordered(t)) {
    p.waiting = !players.includes(p)
    p.holeCards = p.waiting
      ? []
      : Array.from({ length: t.config.gameType === 'omaha' ? 4 : 2 }, () => t.deck.pop()!)
    p.currentBet = 0
    p.isFolded = p.hasActed = false
  }
  const game: CashGame = {
    gameId,
    tableId: t.tableId,
    handNumber: ++t.handNumber,
    // Keep the dealt order even if a folded player leaves before settlement.
    seats: players.map(p => ({id:p.id, username:p.username, seat:p.position!.seat, openingStack:p.chips})),
    dealerId: dealer.id,
    smallBlindId: sb.id,
    bigBlindId: bb.id,
    phase: GamePhase.PRE_FLOP,
    currentBet: t.config.bigBlind,
    minRaise: t.config.bigBlind,
    contributions: Object.fromEntries(players.map(p => [p.id, 0])),
    communityCards: [],
    sidePots: [],
    pots: [],
    pot: 0,
    timestamp: new Date(),
  }
  t.actions = []
  delete t.actionsTruncated
  t.game = game
  commit(game, sb, Math.min(sb.chips, t.config.smallBlind))
  commit(game, bb, Math.min(bb.chips, t.config.bigBlind))
  game.blindPosts = [
    {playerId:sb.id, type:'small_blind', amount:sb.currentBet},
    {playerId:bb.id, type:'big_blind', amount:bb.currentBet},
  ]
  advance(t, bb.position!.seat)
  return true
}

export function foldOnExit(t: Table, p: Seat) {
  if (!running(t) || !playing(p)) return
  if (!p.chips) {
    p.leaving = true
    return
  }
  const actor = t.players.get(t.game!.activePlayerId!)
  recordAction(t, p.id, 'fold', 0, true)
  p.isFolded = true
  // Keep the same turn and deadline if another player leaves out of turn.
  advance(t, actor && actor !== p ? actor.position!.seat - 1 : p.position!.seat)
}

function recordAction(t: Table, playerId: string, action: string, chips: number, automatic: boolean, raised = false) {
  const actions = t.actions ??= []
  // Use the authoritative turn clock, including network delay. Forced actions
  // and historical turns without a deadline aren't player timing samples.
  const deadline = t.game!.deadline
  const budget = 1000 * Math.max(1, Math.min(120, t.config.timeBank || 30))
  const ms = deadline && !automatic ? Date.now() - (deadline - budget) : -1
  if (actions.length < (t.tournament?.boards ? 40 : 128)) actions.push({
    playerId, action, chips, raised, phase: t.game!.phase, automatic,
    ...(ms >= 0 && ms < budget ? { decisionMs: ms } : {}),
  })
  else t.actionsTruncated = true
}

export function act(t: Table, id: string, action: string, amount?: number, automatic = false): string | undefined {
  const g = t.game
  const p = t.players.get(id)
  if (!g || !running(t) || !p || !playing(p) || g.activePlayerId !== id || !p.chips)
    return 'Not your turn'
  const previousBet = g.currentBet
  const stack = p.chips
  const due = g.currentBet - p.currentBet
  if (action === 'fold') p.isFolded = true
  else if (action === 'check') {
    if (due) return 'Must call or fold'
  } else if (action === 'call') {
    if (!due) return 'Nothing to call'
    commit(g, p, Math.min(p.chips, due))
  } else if (['raise', 'bet', 'all_in', 'all-in', 'allin'].includes(action)) {
    const shove = action.startsWith('all')
    const add = shove ? p.chips : amount
    if (!add || !Number.isSafeInteger(add) || add <= 0 || add > p.chips) return 'Invalid bet amount'
    if (t.config.bettingStructure === 'pot_limit' && add > g.pot + 2 * due)
      return 'Bet exceeds pot limit'
    const raise = add - due
    if (raise <= 0 && !shove) return 'Raise must exceed current bet'
    if (raise > 0) {
      if (p.hasActed && due < g.minRaise) return 'Betting has not reopened'
      if (raise < g.minRaise && add !== p.chips) return 'Below minimum raise'
      g.currentBet += raise
      if (raise >= g.minRaise) g.minRaise = raise
    }
    commit(g, p, add)
  } else return 'Unknown action'
  recordAction(t, id, action, stack - p.chips, automatic, g.currentBet > previousBet)
  p.hasActed = true
  delete g.deadline
  advance(t, p.position!.seat)
  return undefined
}
