import { advancedStatistics } from './advanced-statistics';
import { Router, IRequest } from 'itty-router';
import { StatsQuerySchema, StatsQuery, WorkerEnvironment } from '@primo-poker/shared';
import {
  createSuccessResponse as ok,
  createErrorResponse as error,
} from '../utils/response-helpers';
import { statisticsRateLimiter } from '../middleware/rate-limiter';
import { z } from 'zod';

type Score = {
  playerId: string;
  handsPlayed: number;
  handsWon: number;
  winnings: number;
  winRate: number;
  roi: number;
  lastActiveAt: number | null;
};
type Profile = { playerId: string; displayName: string; isPublic: boolean; deletedAt?: string };
type Env = WorkerEnvironment & { PROFILE_DO: DurableObjectNamespace };

// Preserve the poker convention for existing clients and expose the
// fraction of hands won separately. Negative BB/100 is a net loss.
function withRates(row: Score) {
  return {
    ...row,
    winRateUnit: 'BB/100',
    bigBlindsPer100: row.winRate,
    handsWonPercent: row.handsPlayed ? Math.round(10000 * row.handsWon / row.handsPlayed) / 100 : 0,
  };
}

function range(query: StatsQuery) {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  switch (query.period) {
    case 'weekly':
      date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
      break;
    case 'monthly':
      date.setUTCDate(1);
      break;
    case 'yearly':
      date.setUTCMonth(0, 1);
      break;
    case 'daily':
      break;
    default:
      date.setTime(0);
  }
  return {
    start: Math.floor((query.startDate ?? date).getTime() / 86400000),
    end: Math.floor((query.endDate?.getTime() ?? Date.now()) / 86400000),
  };
}

async function read(req: IRequest, env: Env = req.env) {
  const url = new URL(req.url);
  const leaderboard = url.pathname === '/api/leaderboards';
  const id = req.params?.playerId === 'me' ? req.user?.userId : req.params?.playerId;
  if (!leaderboard && !z.string().uuid().safeParse(id).success)
    return error('Invalid player ID', 400, 'INVALID_PLAYER_ID');
  const params: Record<string, unknown> = {};
  url.searchParams.forEach((v, k) => {
    if (k === 'limit' || k === 'offset') params[k] = Number(v);
    else if (k === 'playerIds') params[k] = v.split(',');
    else if (k === 'startDate' || k === 'endDate') params[k] = new Date(v);
    else params[k] = v;
  });
  const parsed = StatsQuerySchema.safeParse(params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.code === 'unrecognized_keys' ? issue.keys[0] : issue?.path[0];
    return error('Invalid statistics query', 400, 'INVALID_QUERY', String(field ?? 'query'));
  }
  const query = parsed.data;
  const { start, end } = range(query);
  if (start > end) return error('Invalid period', 400, 'INVALID_QUERY', 'endDate');
  const period = query.period ?? 'all_time',
    gameType = query.gameType ?? 'all';
  try {
    const names = new Map<string, string>();
    if (leaderboard || (id !== req.user?.userId && !req.user?.roles?.includes('admin'))) {
      const ns = env.PROFILE_DO;
      const response = await ns.get(ns.idFromName('profiles')).fetch('http://internal/profiles');
      if (!response.ok) throw Error('Profiles unavailable');
      for (const p of await response.json<Profile[]>())
        if (p.isPublic === true && !p.deletedAt) names.set(p.playerId, p.displayName);
      if (!leaderboard && !names.has(id)) return error('Forbidden', 403, 'FORBIDDEN');
    }
    const lobby = env.LOBBY_COORDINATOR!;
    let rows: Score[] = [];
    {
      const response = await lobby
        .get(lobby.idFromName('main-lobby'))
        .fetch('http://internal/scores', {
          method: 'POST',
          body: JSON.stringify({ start, end, gameType, player: leaderboard ? null : id }),
        });
      if (!response.ok) throw Error('Statistics unavailable');
      rows = await response.json<Score[]>();
    }
    if (!leaderboard) {
      const stats = rows[0] ?? {
        playerId: id,
        handsPlayed: 0,
        handsWon: 0,
        trackedHands: 0, vpip: 0, pfr: 0, showdowns: 0, showdownWins: 0,
        tournamentsPlayed: 0, tournamentsWon: 0, tournamentPrizes: 0,
        winnings: 0,
        winRate: 0,
        roi: 0,
        lastActiveAt: null,
      };
      return ok({ playerId: id, statistics: [{ ...withRates(stats), period, gameType }], period, gameType });
    }
    const { offset, limit, sortBy, sortOrder } = query;
    const visible = rows.filter(
      r =>
        names.has(r.playerId) &&
        (!query.playerId || query.playerId === r.playerId) &&
        (!query.playerIds || query.playerIds.includes(r.playerId))
    );
    visible.sort(
      (a, b) =>
        (sortOrder === 'asc' ? 1 : -1) * (a[sortBy] - b[sortBy]) ||
        a.playerId.localeCompare(b.playerId)
    );
    const hasMore = offset + limit < visible.length;
    return ok({
      leaderboard: visible.slice(offset, offset + limit).map((r, i) => ({
        ...withRates(r),
        rank: offset + i + 1,
        displayName: names.get(r.playerId),
        value: r[sortBy],
      })),
      query: { period, gameType, sortBy, sortOrder, offset, limit },
      pagination: { total: visible.length, hasMore, nextOffset: hasMore ? offset + limit : null },
    });
  } catch {
    return error('Statistics temporarily unavailable', 503);
  }
}

export function createStatisticsRoutes() {
  const router = Router();
  router.get('/api/players/me/statistics/advanced', statisticsRateLimiter.middleware(), advancedStatistics);
  router.get('/api/players/:playerId/statistics', statisticsRateLimiter.middleware(), read);
  router.get('/api/leaderboards', statisticsRateLimiter.middleware(), read);
  return router;
}
export const statisticsRoutes = createStatisticsRoutes();
