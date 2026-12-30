import { z } from 'zod';
import { lobby, type InboxEnv } from './inbox';
import { failure } from './cases';

const chips = z.number().int().positive().max(1000000);
export const terms = z
  .object({
    gameType: z.enum(['texas_holdem', 'omaha']),
    bettingStructure: z.enum(['no_limit', 'pot_limit']),
    smallBlind: chips,
    bigBlind: chips,
    maxPlayers: z.number().int().min(2).max(10),
    buyIn: chips,
    autoConsolidate: z.boolean(),
  })
  .strict();
const uuid = z.string().uuid();
const inputs = {
  preferences: terms.partial(),
  'quick-seat': z
    .object({ idempotencyKey: uuid, preferences: terms.partial().optional() })
    .strict(),
  queue: z
    .object({
      preferences: terms.partial().optional(),
      tableId: uuid.optional(),
      startsAt: z.number().int().safe().optional(),
    })
    .strict(),
  accept: z.object({ ticketId: uuid }).strict(),
  cancel: z.object({ ticketId: uuid }).strict(),
  consolidation: z.object({ tableId: uuid, enabled: z.boolean() }).strict(),
};
export async function matchRoute(req: Request, env: InboxEnv, player: string, path: string) {
  const action = path === 'matchmaking' ? 'status' : path.slice('matchmaking/'.length);
  if (action !== 'status' && !Object.hasOwn(inputs, action))
    return failure(404, 'Unknown matchmaking action', 'MATCH_NOT_FOUND');
  if (req.method !== (action === 'status' ? 'GET' : 'POST'))
    return failure(405, 'Unsupported method');
  let body: unknown = {};
  const url = new URL(req.url);
  if (url.search) {
    const tableId = url.searchParams.get('tableId');
    if (action !== 'status' || [...url.searchParams].length !== 1 || !uuid.safeParse(tableId).success)
      return failure(400, 'Invalid matchmaking query', 'INVALID_MATCH_INPUT', 'tableId');
    body = { tableId };
  }
  if (action !== 'status') {
    const parsed = inputs[action as keyof typeof inputs].safeParse(
      await req.json().catch(() => null)
    );
    if (!parsed.success)
      return failure(
        400,
        'Invalid matchmaking input',
        'INVALID_MATCH_INPUT',
        String(parsed.error.issues[0]?.path[0] ?? 'body')
      );
    body = parsed.data;
  }
  return lobby(env).fetch('https://internal/matches/player', {
    method: 'POST',
    body: JSON.stringify({ player, action, body }),
  });
}
