// Global challenges are separate from club league seasons. Their only inputs
// are new receipts accepted by the lobby's existing settlement transaction.
const day = 86_400_000;
const grace = 2 * day;
type Period = 'daily' | 'weekly' | 'seasonal';
type Delta = Partial<
  Record<'cashHands' | 'cashWins' | 'tournamentsPlayed' | 'tournamentsPaid', number>
>;
type Metric = keyof Delta | 'activeDays';

function objective(
  id: string,
  period: Period,
  name: string,
  description: string,
  metric: Metric,
  target: number,
  rewardId: string
) {
  return { id, period, name, description, metric, target, rewardId };
}
const objectives = [
  objective('daily-deal', 'daily', 'First deal', 'Finish a cash hand', 'cashHands', 1, 'regular'),
  objective(
    'daily-pots',
    'daily',
    'Double up',
    'Win a share of two cash pots',
    'cashWins',
    2,
    'ember'
  ),
  objective(
    'weekly-hands',
    'weekly',
    'Ten hands',
    'Finish ten cash hands',
    'cashHands',
    10,
    'tidal'
  ),
  objective(
    'weekly-days',
    'weekly',
    'Three visits',
    'Play on three different UTC dates',
    'activeDays',
    3,
    'returning-star'
  ),
  objective(
    'weekly-event',
    'weekly',
    'On the circuit',
    'Finish a tournament',
    'tournamentsPlayed',
    1,
    'contender'
  ),
  objective(
    'season-hands',
    'seasonal',
    'Century',
    'Finish 100 cash hands',
    'cashHands',
    100,
    'centurion'
  ),
  objective(
    'season-days',
    'seasonal',
    'Two weeks of play',
    'Play on 14 different UTC dates',
    'activeDays',
    14,
    'aurora'
  ),
  objective(
    'season-events',
    'seasonal',
    'Tour veteran',
    'Finish five tournaments',
    'tournamentsPlayed',
    5,
    'globetrotter'
  ),
  objective(
    'season-payout',
    'seasonal',
    'In the prizes',
    'Place in the money in a tournament',
    'tournamentsPaid',
    1,
    'crown'
  ),
];
function frame(id: string, name: string, colors: [string, string]) {
  return { id, slot: 'frame', name, colors };
}
function title(id: string, name: string) {
  return { id, slot: 'title', name };
}
const milestones = [
  { stars: 10, rewardId: 'stargazer' },
  { stars: 30, rewardId: 'eclipse' },
  { stars: 100, rewardId: 'constellation' },
];
export const cosmetics = [
  title('regular', 'Table Regular'),
  frame('ember', 'Ember', ['#FC9842', '#DE3444']),
  frame('tidal', 'Tidal', ['#4ADEFF', '#225BCE']),
  title('returning-star', 'Returning Star'),
  title('contender', 'Contender'),
  title('centurion', 'Centurion'),
  frame('aurora', 'Aurora', ['#1ED3A7', '#884FFF']),
  title('globetrotter', 'Globetrotter'),
  frame('crown', 'Crown', ['#FFE381', '#B87210']),
  title('stargazer', 'Stargazer'),
  frame('eclipse', 'Eclipse', ['#F59CD7', '#4842AB']),
  title('constellation', 'Constellation'),
];

function windows(time: number) {
  const date = new Date(time);
  const year = date.getUTCFullYear(),
    month = 3 * Math.floor(date.getUTCMonth() / 3);
  const midnight = Math.floor(time / day) * day;
  const monday = midnight - ((date.getUTCDay() + 6) % 7) * day;
  return {
    daily: { startsAt: midnight, endsAt: midnight + day },
    weekly: { startsAt: monday, endsAt: monday + 7 * day },
    seasonal: { startsAt: Date.UTC(year, month, 1), endsAt: Date.UTC(year, month + 3, 1) },
  };
}
export function challengeCatalog(time: number) {
  const dates = windows(time);
  return {
    version: 1,
    objectives: objectives.map(o => ({ ...o, ...dates[o.period] })),
    cosmetics,
    milestones,
  };
}
type Bucket = {
  endsAt: number;
  totals: Delta;
  dates: number[];
  completed: Record<string, number>;
};
export type ChallengeState = {
  stars: number;
  earned: Record<string, number>;
  periods: Record<string, Bucket>;
};
export function newChallenges(): ChallengeState {
  return { stars: 0, earned: {}, periods: {} };
}
function key(period: Period, start: number) {
  return period + '-' + start;
}
function current(bucket: Bucket | undefined, metric: Metric) {
  return metric === 'activeDays' ? (bucket?.dates.length ?? 0) : (bucket?.totals[metric] ?? 0);
}

// Use the actual completion date even when a table retries after midnight.
// Keep at most three daily, two weekly and two seasonal buckets per account.
export function advanceChallenges(state: ChallengeState, time: number, delta: Delta, now: number) {
  const challengeCompletions: { id: string; startsAt: number }[] = [];
  const cosmeticIds: string[] = [];
  if (time < now - grace || time > now + 60_000) return;
  for (const [id, bucket] of Object.entries(state.periods))
    if (bucket.endsAt <= now - grace) delete state.periods[id];
  const dates = windows(time);
  const date = dates.daily.startsAt / day;
  function award(id: string) {
    if (Object.hasOwn(state.earned, id)) return;
    state.earned[id] = time;
    cosmeticIds.push(id);
  }
  for (const period of ['daily', 'weekly', 'seasonal'] as const) {
    const { startsAt, endsAt } = dates[period];
    const bucket: Bucket = (state.periods[key(period, startsAt)] ??= {
      endsAt,
      totals: {},
      dates: [],
      completed: {},
    });
    for (const field of [
      'cashHands',
      'cashWins',
      'tournamentsPlayed',
      'tournamentsPaid',
    ] as const) {
      if (delta[field]) bucket.totals[field] = (bucket.totals[field] ?? 0) + delta[field];
    }
    if (!bucket.dates.includes(date)) bucket.dates.push(date);
    for (const o of objectives) {
      if (
        o.period !== period ||
        Object.hasOwn(bucket.completed, o.id) ||
        current(bucket, o.metric) < o.target
      )
        continue;
      bucket.completed[o.id] = time;
      state.stars++;
      challengeCompletions.push({ id: o.id, startsAt });
      award(o.rewardId);
    }
  }
  if (!challengeCompletions.length) return;
  for (const m of milestones) if (state.stars >= m.stars) award(m.rewardId);
  return { challengeCompletions, cosmeticIds };
}
export function challengeBoard(state: ChallengeState | undefined, time: number) {
  const { objectives, version } = challengeCatalog(time);
  const stars = state?.stars ?? 0;
  return {
    version,
    stars,
    nextMilestone: milestones.find(m => m.stars > stars) ?? null,
    inventory: cosmetics.flatMap(c => {
      const unlockedAt = state?.earned[c.id];
      return unlockedAt === undefined ? [] : [{ id: c.id, unlockedAt }];
    }),
    objectives: objectives.map(o => {
      const bucket = state?.periods[key(o.period, o.startsAt)];
      const count = current(bucket, o.metric);
      return {
        ...o,
        current: count,
        remaining: Math.max(0, o.target - count),
        completedAt: bucket?.completed[o.id] ?? null,
      };
    }),
  };
}
