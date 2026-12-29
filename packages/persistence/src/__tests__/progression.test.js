const { progressionRules, progressionView } = require('../progression');
const blank = {
  cashHands: 0,
  cashWins: 0,
  tournamentsPlayed: 0,
  tournamentsPaid: 0,
  tournamentsWon: 0,
  leagueEvents: 0,
  leagueWins: 0,
};
const titles = { seasonTitles: 0, firstTitleAt: null };
test.each([
  [0, 1, 100],
  [19, 1, 5],
  [20, 2, 200],
  [59, 2, 5],
  [60, 3, 300],
  [200, 5, 500],
])('cash volume %i reaches the correct cumulative threshold', (cashHands, level, left) => {
  const view = progressionView({ totals: { ...blank, cashHands }, earned: {} }, titles);
  expect(view.level).toBe(level);
  expect(view.xpToNextLevel).toBe(left);
  expect(view.levelStartXp).toBeLessThanOrEqual(view.xp);
});
test('a title conveys a badge without adding tournament XP twice', () => {
  const view = progressionView(
    {
      totals: { ...blank, tournamentsPlayed: 1, tournamentsPaid: 1, tournamentsWon: 1 },
      earned: { 'first-tournament': null, 'first-prize': 42, 'tournament-winner': 42 },
    },
    { seasonTitles: 2, firstTitleAt: 1234 }
  );
  expect(view).toMatchObject({ level: 2, xp: 100, unlockedCount: 4 });
  expect(view.achievements.find(b => b.id === 'first-tournament')).toMatchObject({
    unlocked: true,
    imported: true,
    unlockedAt: null,
  });
  expect(view.achievements.find(b => b.id === 'season-champion')).toMatchObject({
    unlocked: true,
    current: 2,
    unlockedAt: 1234,
  });
  expect(view.milestones.find(b => b.metric === 'tournamentsPlayed').remaining).toEqual(9);
  const ids = progressionRules.achievements.map(b => b.id);
  expect(new Set(ids).size).toBe(ids.length);
});
