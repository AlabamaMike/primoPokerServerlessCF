import { z } from 'zod';
import { lobby, type InboxEnv } from './inbox';
import { failure, success } from './cases';
import { RankingStore, progress, quarter, rules, type Ladder } from './ranking-store';

const seasonId = z.string().regex(/^\d{4}-Q[1-4]$/);
const number = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(z.number().int().safe());
const query = z
  .object({ season: seasonId.optional(), ladder: z.enum(['cash', 'tournament']).optional() })
  .strict();
const page = query.extend({
  limit: number.pipe(z.number().min(1).max(50)).optional(),
  offset: number.optional(),
});
const change = z.object({ season: seasonId, visible: z.boolean() }).strict();
type Input = {
  player: string;
  action: string;
  season?: string;
  ladder?: Ladder;
  visible?: boolean;
  limit?: number;
  offset?: number;
};

export async function rankingRoute(req: Request, env: InboxEnv, player: string, path: string) {
  const action = path === 'rankings' ? 'board' : path.slice('rankings/'.length);
  if (!['board', 'seasons', 'me', 'visibility'].includes(action) || path === 'rankings/board')
    return failure(404, 'Ranking route not found', 'NOT_FOUND');
  const edit = action === 'visibility';
  if (req.method !== (edit ? 'POST' : 'GET')) return failure(405, 'Method not allowed');
  const params = new URL(req.url).searchParams;
  const invalid = () =>
    failure(400, 'Check season, ladder and pagination', 'INVALID_RANKING_INPUT');
  const fields: Record<string, string> = Object.create(null);
  let duplicate = false;
  params.forEach((v, k) => {
    if (Object.hasOwn(fields, k)) duplicate = true;
    fields[k] = v;
  });
  if (duplicate || ((edit || action === 'seasons') && Object.keys(fields).length)) return invalid();
  const parsed = edit
    ? change.safeParse(await req.json().catch(() => null))
    : (action === 'board' ? page : query).safeParse(fields);
  if (!parsed.success) return invalid();
  return lobby(env).fetch('https://internal/rankings', {
    method: 'POST',
    body: JSON.stringify({ player, action, ...parsed.data }),
  });
}

type Env = { PROFILE_DO: DurableObjectNamespace; DB: D1Database };
// Resolve display names at read time, including on archived pages. Never save
// names, private profile data or a stale copy of profile visibility.
async function visibleNames(env: Env, players: string[]) {
  const names = new Map<string, string>();
  if (!players.length) return names;
  const profiles = env.PROFILE_DO;
  const res = await profiles
    .get(profiles.idFromName('profiles'))
    .fetch('https://internal/public-names', {
      method: 'POST',
      body: JSON.stringify(players),
    });
  if (!res.ok) throw Error('Profile directory unavailable');
  const candidates = new Map(await res.json<[string, string][]>());
  const ids = [...candidates.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await env.DB.prepare(
      `SELECT id FROM players p WHERE p.id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS(SELECT 1 FROM account_restrictions WHERE player_id=p.id AND type='BAN' AND status='ACTIVE'
      AND (expires_at IS NULL OR expires_at>?))`
    )
      .bind(JSON.stringify(ids.slice(i, i + 500)), Date.now())
      .all<{ id: string }>();
    for (const { id } of rows.results) names.set(id, candidates.get(id)!);
  }
  return names;
}
export class Rankings {
  constructor(
    readonly store: RankingStore,
    private env: Env,
    private storage: DurableObjectStorage
  ) {}
  private async close(q: number, now: number) {
    if (this.store.closed(q)) return;
    const names = await visibleNames(this.env, this.store.participants(q));
    this.storage.transactionSync(() => this.store.finalize(q, now, names));
  }
  async hourly(now: number) {
    for (const item of this.store.seasons(now)) {
      if (item.state === 'final') await this.close(quarter(item.startsAt), now);
    }
    this.store.clean(now);
  }
  async read(input: Input, now: number) {
    const { player, action, ladder = 'cash', limit = 20, offset = 0 } = input;
    const seasons = this.store.seasons(now);
    if (action === 'seasons') return success({ serverTime: now, seasons, rules });
    const season = input.season ? seasons.find(s => s.id === input.season) : seasons[0];
    if (!season) return failure(404, 'Season not available', 'SEASON_NOT_FOUND');
    const q = quarter(season.startsAt);
    if (action === 'visibility') {
      if (input.visible) {
        if (season.state !== 'active') return failure(409, 'Season ended', 'SEASON_CLOSED');
        if (!(await visibleNames(this.env, [player])).has(player))
          return failure(409, 'A public profile is required', 'PUBLIC_PROFILE_REQUIRED');
        if (Date.now() >= season.endsAt) return failure(409, 'Season ended', 'SEASON_CLOSED');
      }
      this.store.share(q, player, !!input.visible);
      return success({ season: season.id, visible: !!input.visible });
    }
    if (season.state === 'final') await this.close(q, now);
    const ids = this.store.participants(q);
    if (action === 'me' && !ids.includes(player)) ids.push(player);
    const names = await visibleNames(this.env, ids);
    const rows = this.store.standings(q, ladder, names);
    if (action === 'me') {
      const score = this.store.get(q, ladder, player);
      const rank = rows.find(r => r.playerId === player)?.rank ?? null;
      return success({
        season,
        ladder,
        ...progress(ladder, score),
        rank,
        optedIn: this.store.optedIn(q, player),
        publicProfile: names.has(player),
        finalRank: score?.finalRank ?? null,
        champion: score?.finalRank === 1,
      });
    }
    const next = offset + limit;
    return success({
      season,
      ladder,
      entries: rows.slice(offset, next),
      pagination: {
        total: rows.length,
        limit,
        offset,
        nextOffset: next < rows.length ? next : null,
      },
    });
  }
}
