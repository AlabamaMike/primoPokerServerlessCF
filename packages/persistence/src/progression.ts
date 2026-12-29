import { advanceChallenges, newChallenges, type ChallengeState } from './challenges';
// Private account totals. Only the lobby's committed cash and finish records
// can advance them. An award never authorizes a wallet or standings write.
type Totals = {
  cashHands: number;
  cashWins: number;
  tournamentsPlayed: number;
  tournamentsPaid: number;
  tournamentsWon: number;
  leagueEvents: number;
  leagueWins: number;
};
type Metric = keyof Totals | 'level' | 'seasonTitles';
type Rarity = 'common' | 'rare' | 'epic' | 'legendary';
type Entry = {
  id: string;
  name: string;
  description: string;
  metric: Metric;
  target: number;
  rarity: Rarity;
};
function badge(
  id: string,
  name: string,
  description: string,
  metric: Metric,
  target: number,
  rarity: Rarity
): Entry {
  return { id, name, description, metric, target, rarity };
}
export const achievements = [
  badge('first-hand', 'Welcome to the Table', 'Complete a cash hand', 'cashHands', 1, 'common'),
  badge('first-win', 'First Pot', 'Win a share of a cash pot', 'cashWins', 1, 'common'),
  badge('ten-hands', 'Regular', 'Complete 10 cash hands', 'cashHands', 10, 'common'),
  badge('hundred-hands', 'Century Player', 'Complete 100 cash hands', 'cashHands', 100, 'rare'),
  badge('thousand-hands', 'Grinder', 'Complete 1,000 cash hands', 'cashHands', 1000, 'epic'),
  badge(
    'ten-thousand-hands',
    'Poker Veteran',
    'Complete 10,000 cash hands',
    'cashHands',
    10000,
    'legendary'
  ),
  badge('ten-wins', 'Double Digits', 'Win a share of 10 cash hands', 'cashWins', 10, 'rare'),
  badge('hundred-wins', 'Pot Collector', 'Win a share of 100 cash hands', 'cashWins', 100, 'epic'),
  badge(
    'first-tournament',
    'On the Board',
    'Finish a tournament',
    'tournamentsPlayed',
    1,
    'common'
  ),
  badge('first-prize', 'In the Money', 'Earn a tournament prize', 'tournamentsPaid', 1, 'rare'),
  badge('tournament-winner', 'Champion', 'Win a tournament', 'tournamentsWon', 1, 'epic'),
  badge(
    'ten-tournaments',
    'Circuit Regular',
    'Finish 10 tournaments',
    'tournamentsPlayed',
    10,
    'rare'
  ),
  badge('ten-titles', 'Trophy Cabinet', 'Win 10 tournaments', 'tournamentsWon', 10, 'legendary'),
  badge('league-debut', 'League Debut', 'Finish a league event', 'leagueEvents', 1, 'common'),
  badge('league-winner', 'Club Victory', 'Win a league event', 'leagueWins', 1, 'epic'),
  badge(
    'season-champion',
    'Season Champion',
    'Win a finalized league season',
    'seasonTitles',
    1,
    'legendary'
  ),
  badge('level-five', 'Rising Star', 'Reach level 5', 'level', 5, 'rare'),
  badge('level-ten', 'All Star', 'Reach level 10', 'level', 10, 'epic'),
  badge('level-twenty', 'Hall of Fame', 'Reach level 20', 'level', 20, 'legendary'),
];
export const progressionRules = {
  version: 1,
  maxFeatured: 3,
  xp: { cashHands: 5, cashWins: 5, tournamentsPlayed: 30, tournamentsPaid: 10, tournamentsWon: 60 },
  levelStep: 100,
  achievements,
};
type Progress = { challenges?: ChallengeState; totals: Totals; earned: Record<string, number | null> };
export type ProgressNotice = {
  player: string;
  xp: number;
  level: number;
  levelUp: boolean;
  badges: string[];
  challengeCompletions?: {id: string; startsAt: number}[];
  cosmeticIds?: string[];
};
function levelInfo(t: Totals) {
  const xp = Object.entries(progressionRules.xp).reduce(
    (n, [key, value]) => n + t[key as keyof Totals] * value,
    0
  );
  const step = progressionRules.levelStep;
  const level = Math.floor((1 + Math.sqrt(1 + (8 * xp) / step)) / 2);
  const levelStartXp = (step * level * (level - 1)) / 2;
  const nextLevelXp = levelStartXp + step * level;
  return { xp, level, levelStartXp, nextLevelXp, xpToNextLevel: nextLevelXp - xp };
}

export function initializeProgression(sql: SqlStorage) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS player_progress (player TEXT PRIMARY KEY, data TEXT NOT NULL)'
  );
  sql.exec('CREATE INDEX IF NOT EXISTS progression_finishes ON finishes(player)');
  sql.exec('CREATE INDEX IF NOT EXISTS progression_club_scores ON club_scores(player)');
}

// Seed from lifetime aggregates once, before applying the new receipt.
// Old counters don't identify the hand that crossed each threshold.
function load(sql: SqlStorage, player: string): Progress {
  const existing = sql
    .exec<{ data: string }>('SELECT data FROM player_progress WHERE player=?', player)
    .toArray()[0];
  if (existing) return JSON.parse(existing.data);
  const totals = sql
    .exec<Totals>(
      `WITH cash AS (
  SELECT hands,wins FROM scores WHERE player=?1
  UNION ALL SELECT hands,wins FROM club_scores WHERE player=?1
 ), results AS (
  SELECT f.prize, json_extract(e.data,'$.winnerId')=?1 AS won,
    json_extract(e.data,'$.seasonId') IS NOT NULL AS league
  FROM finishes f JOIN events e ON e.id=f.event WHERE f.player=?1
 )
 SELECT (SELECT coalesce(sum(hands),0) FROM cash) cashHands,
 (SELECT coalesce(sum(wins),0) FROM cash) cashWins,
 count(*) tournamentsPlayed,coalesce(sum(prize>0),0) tournamentsPaid,
 coalesce(sum(won),0) tournamentsWon,coalesce(sum(league),0) leagueEvents,
 coalesce(sum(league AND won),0) leagueWins FROM results`,
      player
    )
    .toArray()[0]!;
  const row: Progress = { totals, earned: {} };
  unlock(row, null);
  return row;
}
function unlock(row: Progress, time: number | null) {
  const values = { ...row.totals, level: levelInfo(row.totals).level, seasonTitles: 0 };
  const added: string[] = [];
  for (const b of achievements) {
    if (values[b.metric] < b.target || Object.hasOwn(row.earned, b.id)) continue;
    row.earned[b.id] = time;
    added.push(b.id);
  }
  return added;
}

export function credit(
  sql: SqlStorage,
  player: string,
  time: number,
  delta: Partial<Totals>,
  alerts: ProgressNotice[]
) {
  const row = load(sql, player);
  const previous = levelInfo(row.totals).level;
  for (const key of Object.keys(delta) as (keyof Totals)[]) row.totals[key] += delta[key]!;
  const badges = unlock(row, time);
  const rewards = advanceChallenges(row.challenges ??= newChallenges(), time, delta, Date.now());
  const { xp, level } = levelInfo(row.totals);
  sql.exec(
    'INSERT INTO player_progress VALUES(?,?) ON CONFLICT(player) DO UPDATE SET data=excluded.data',
    player,
    JSON.stringify(row)
  );
  if (badges.length || level > previous || rewards)
    alerts.push({ player, xp, level, levelUp: level > previous, badges, ...rewards });
}
export function readProgress(sql: SqlStorage, player: string) {
  return load(sql, player);
}
export function progressionView(
  row: Progress,
  titles: { seasonTitles: number; firstTitleAt: number | null }
) {
  const info = levelInfo(row.totals);
  const totals = { ...row.totals, seasonTitles: titles.seasonTitles };
  const values = { ...totals, level: info.level };
  const earned = { ...row.earned };
  if (titles.seasonTitles) earned['season-champion'] = titles.firstTitleAt;
  const entries = achievements.map(a => {
    const unlocked = Object.hasOwn(earned, a.id),
      current = values[a.metric];
    return {
      ...a,
      current,
      remaining: Math.max(0, a.target - current),
      unlocked,
      unlockedAt: earned[a.id] ?? null,
      imported: unlocked && earned[a.id] === null,
    };
  });
  const milestones = entries.filter(
    (a, i) => !a.unlocked && entries.findIndex(b => !b.unlocked && b.metric === a.metric) === i
  );
  return {
    version: progressionRules.version,
    ...info,
    totals,
    achievements: entries,
    unlockedCount: entries.filter(a => a.unlocked).length,
    milestones,
  };
}
