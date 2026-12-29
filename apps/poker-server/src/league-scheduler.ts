import { TableConfigSchema, TournamentTemplateSchema } from '@primo-poker/shared';

export type LeagueEnv = { DB: D1Database; GAME_TABLES: DurableObjectNamespace };
const minute = 60000;
export const leadTime = 7 * 86400000;
type Job = {
  room: string;
  starts: number;
  season: string;
  club: string;
  owner: string;
  settings: string;
};

async function provision(env: LeagueEnv, job: Job) {
  const { room, season, starts, club, owner } = job;
  const {
    buyIn,
    maxPlayers,
    handsPerLevel,
    minPlayers,
    seatsPerTable,
    prizePercentages,
    ...settings
  } = TournamentTemplateSchema.parse(JSON.parse(job.settings));
  const config = TableConfigSchema.parse({
    ...settings,
    id: room,
    maxPlayers: Math.min(maxPlayers, seatsPerTable),
    gameFormat: 'tournament',
    minBuyIn: buyIn,
    maxBuyIn: buyIn,
    smallBlind: Math.floor(settings.bigBlind / 2),
  });
  const ns = env.GAME_TABLES;
  const res = await ns.get(ns.idFromName(room)).fetch('https://internal/create-tournament', {
    method: 'POST',
    headers: { 'X-Creator-ID': owner, 'X-League-Season': season },
    body: JSON.stringify({
      clubId: club,
      config: { ...config, maxPlayers },
      handsPerLevel,
      settings: { minPlayers, seatsPerTable, prizePercentages, startsAt: starts },
    }),
  });
  // Finish the subrequest before opening the next room. Leaving multiple
  // response streams unread can keep the scheduled invocation alive.
  const receipt = await res.json<{ id?: string }>();
  if (!res.ok)
    return starts <= Date.now()
      ? 'MISSED_START'
      : res.status === 409
        ? 'CLUB_GAME_LIMIT'
        : 'SCHEDULING_FAILED';
  return receipt.id === room ? null : 'SCHEDULING_FAILED';
}

// D1 commits the full calendar before any network call. Concurrent dispatches
// always use the same DO name, including after a crash or ambiguous response.
export async function runCalendar(env: LeagueEnv, seasonId: string | null = null) {
  const now = Date.now();
  const jobs = await env.DB.prepare(
    `SELECT e.room,e.starts,e.season,s.club,m.player owner,t.settings
  FROM league_events e JOIN club_seasons s ON e.season=s.id
  JOIN club_templates t ON s.template=t.id JOIN poker_clubs c ON c.id=s.club
  JOIN club_members m ON m.club=c.id AND m.role='owner'
  WHERE e.due<=? AND (? IS NULL OR e.season=?) AND c.status='active' AND s.status='active'
  ORDER BY e.due,e.starts LIMIT 25`
  )
    .bind(now, seasonId, seasonId)
    .all<Job>();
  for (const job of jobs.results) {
    let error: string | null;
    try {
      error = await provision(env, job);
    } catch {
      error = 'SCHEDULING_FAILED';
    }
    const checked = Date.now();
    const retry = error && error !== 'MISSED_START' ? checked + 10 * minute : null;
    await env.DB.prepare(
      `UPDATE league_events SET attempts=attempts+1,checked=?,error=?,due=?
    WHERE room=? AND due IS NOT NULL`
    )
      .bind(checked, error, retry, job.room)
      .run();
  }
}
