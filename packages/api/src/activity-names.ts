interface Entry {
  id: string
  username?: string
}
interface Finish {
  playerId: string
  username?: string
}
export interface EventNames {
  creatorId?: string
  creatorUsername?: string
  entrants?: string[]
  entrantDetails?: Entry[]
  finishes?: Finish[]
}

// Only enrich records the caller is already allowed to read. Never add an
// arbitrary account lookup or include profile, email or private queue data.
export async function fillMissingNames(
  db: D1Database | undefined,
  hands: { players?: Entry[] }[] = [],
  events: EventNames[] = []
) {
  const missing = new Map<string, (Entry | Finish)[]>()
  function add(id: string, item: Entry | Finish) {
    if (item.username) return
    if (!missing.has(id)) missing.set(id, [])
    missing.get(id)!.push(item)
  }
  for (const hand of hands) for (const p of hand.players ?? []) add(p.id, p)
  const creators=new Map<EventNames,Entry>()
  for (const event of events) {
    if(event.creatorId && !event.creatorUsername) {
      const item={id:event.creatorId}
      creators.set(event,item)
      add(item.id,item)
    }
    event.entrantDetails ??= event.entrants?.map(id => ({ id })) ?? []
    for (const p of event.entrantDetails) add(p.id, p)
    for (const p of event.finishes ?? []) add(p.playerId, p)
  }
  if (!db || !missing.size) return
  // Old records only stored IDs. Preserve deal-time names where available.
  const rows = await db
    .prepare('SELECT id,username FROM players WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify([...missing.keys()]))
    .all<{ id: string; username: string }>()
  for (const row of rows.results)
    for (const item of missing.get(row.id) ?? []) item.username = row.username
  for(const [event,item] of creators) if(item.username) event.creatorUsername=item.username
}
