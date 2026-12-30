import type { IRequest } from 'itty-router';
import { z } from 'zod';
import {
  createSuccessResponse as ok,
  createErrorResponse as error,
} from '../utils/response-helpers';

const ms = 86400000;
const date = z
  .string()
  .regex(/^\d{4}-\d\d-\d\d$/)
  .refine(s => {
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === s;
  });
const filters = z
  .object({
    format: z.enum(['cash', 'tournament']).default('cash'),
    scope: z.enum(['standard', 'club', 'all']).default('standard'),
    gameType: z.enum(['all', 'texas_holdem', 'omaha']).default('all'),
    interval: z.enum(['day', 'week', 'month']).default('day'),
    startDate: date.optional(),
    endDate: date.optional(),
    days: z
      .string()
      .regex(/^(?:[1-9]|[1-8][0-9]|90)$/)
      .optional(),
  })
  .strict();

export function reportQuery(params: URLSearchParams, now: number, onInvalid?: (field:string)=>void) {
  const invalid=(field:string)=>{ onInvalid?.(field); return undefined; };
  const fields: Record<string, string> = Object.create(null);
  let badKey: string | undefined;
  params.forEach((v, k) => {
    if (Object.hasOwn(fields, k) || !Object.hasOwn(filters.shape,k)) badKey ??= k;
    fields[k] = v;
  });
  if (badKey !== undefined) return invalid(badKey.slice(0,64)||'query');
  const result = filters.safeParse(fields);
  if (!result.success) return invalid(String(result.error.issues[0]?.path[0] ?? 'query'));
  const { days, startDate, endDate, ...rest } = result.data;
  if (days && startDate) return invalid('days');
  const today = Math.floor(now / ms);
  const end = endDate ? Date.parse(endDate) / ms : today;
  const start = startDate ? Date.parse(startDate) / ms : end - Number(days ?? 30) + 1;
  if (end > today || end < today - 89) return invalid('endDate');
  if (start < today - 89) return invalid(startDate ? 'startDate' : days ? 'days' : 'endDate');
  if (start > end) return invalid('startDate');
  return { ...rest, start, end };
}

export async function advancedStatistics(req: IRequest) {
  const player = req.user?.userId;
  if (!player) return error('Authentication required', 401, 'UNAUTHORIZED');
  let field = 'query';
  const query = reportQuery(new URL(req.url).searchParams, Date.now(), key=>{field=key;});
  if (!query)
    return error(
      'Use one supported filter per key and UTC dates within the last 90 days',
      400,
      'INVALID_STATISTICS_QUERY', field
    );
  try {
    const ns: DurableObjectNamespace = req.env.LOBBY_COORDINATOR;
    const lobby = ns.get(ns.idFromName('main-lobby'));
    // Yield between bounded batches. Progress survives a disconnect or retry.
    for (let i = 0; i < 12; i++) {
      const r = await lobby.fetch('https://internal/player-statistics', {
        method: 'POST',
        body: JSON.stringify({ ...query, player }),
      });
      if (r.status === 202) continue;
      if (!r.ok) throw Error('Statistics storage unavailable');
      return ok(await r.json());
    }
    const pending = ok({ status: 'preparing' }, 202);
    pending.headers.set('Retry-After', '2');
    return pending;
  } catch {
    return error('Statistics temporarily unavailable', 503, 'STATISTICS_UNAVAILABLE');
  }
}
