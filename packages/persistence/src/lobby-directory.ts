// Only the game objects publish summaries. The Worker exposes read-only projections.
export interface TableSummary {
  id: string
  name: string
  gameType: string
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
}

interface Query {
  filters: { stakes?: string[], seatsAvailable?: string, gameType?: string }
  sort?: { field: string, direction: string }
  cursor?: string
  limit: number
}

export class LobbyDirectory {
  private readonly sql: SqlStorage

  constructor(state: DurableObjectState) {
    this.sql = state.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS listings (
      id TEXT PRIMARY KEY, activity INTEGER, revision INTEGER, summary TEXT
    )`)
    this.sql.exec('CREATE INDEX IF NOT EXISTS listings_activity ON listings(activity)')
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/tables') return new Response(null, { status: 404 })
    const cutoff = Date.now() - 24 * 3600_000
    if (request.method === 'PUT') {
      const row = await request.json<TableSummary>()
      if (row.lastActivity >= cutoff) {
        this.sql.exec(`INSERT INTO listings VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET activity=excluded.activity,
            revision=excluded.revision, summary=excluded.summary
          WHERE excluded.revision >= listings.revision`,
          row.id, row.lastActivity, row.revision, JSON.stringify(row))
      }
      return new Response(null, { status: 204 })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const { filters, sort, cursor, limit } = await request.json<Query>()
    const offset = Number(cursor ?? 0)
    const seats = filters.seatsAvailable
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) ||
        limit < 1 || limit > 100 || (seats && !/^\d+(-\d+)?$/.test(seats))) {
      return new Response('Invalid pagination or seat range', { status: 400 })
    }
    const [min, max] = (seats || '0-10').split('-').map(Number)
    this.sql.exec('DELETE FROM listings WHERE activity < ?', cutoff)
    const rows: TableSummary[] = []
    for (const { summary } of this.sql.exec<{ summary: string }>('SELECT summary FROM listings')) {
      const row: TableSummary = JSON.parse(summary)
      const level = row.bigBlind <= 2 ? 'low' : row.bigBlind <= 10 ? 'medium' : 'high'
      const available = row.maxPlayers - row.playerCount
      if (filters.gameType && filters.gameType !== row.gameType) continue
      if (filters.stakes?.length && !filters.stakes.includes(level) &&
          !filters.stakes.includes(row.smallBlind + '/' + row.bigBlind)) continue
      if (available < min! || available > (max ?? min!)) continue
      rows.push(row)
    }
    const rank = (row: TableSummary) => sort?.field === 'players' ? row.playerCount :
      sort?.field === 'stakes' ? row.bigBlind : row.lastActivity
    const direction = sort?.direction === 'asc' ? 1 : -1
    rows.sort((a, b) => direction * (rank(a) - rank(b)) || a.id.localeCompare(b.id))
    const tables = rows.slice(offset, offset + limit).map(row => ({
      id: row.id, name: row.name, gameType: row.gameType, isActive: row.isActive,
      minBuyIn: row.minBuyIn, maxBuyIn: row.maxBuyIn,
      createdAt: new Date(row.createdAt).toISOString(),
      stakes: { smallBlind: row.smallBlind, bigBlind: row.bigBlind, currency: 'chips' },
      seats: { total: row.maxPlayers, occupied: row.playerCount, available: row.maxPlayers - row.playerCount },
      statistics: { avgPot: 0, handsPerHour: 0, playersPerFlop: 0 }, waitingList: 0
    }))
    const hasMore = offset + limit < rows.length
    return Response.json({ tables, pagination: {
      total: rows.length, hasMore, cursor: hasMore ? String(offset + limit) : undefined
    } })
  }
}
