import { advanceChallenges, challengeBoard, challengeCatalog, newChallenges } from '../challenges';

const day = 86_400_000;
const april = Date.UTC(2024, 3, 1); // Monday, UTC midnight, also a new quarter.
const hand = { cashHands: 1, cashWins: 1 };
const finish = { tournamentsPlayed: 1, tournamentsPaid: 1 };

test('catalog has complete reward coverage and calendar windows across leap days, weeks and years', () => {
  const catalog = challengeCatalog(april);
  const ids = catalog.cosmetics.map(c => c.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect([...catalog.milestones, ...catalog.objectives].map(o => o.rewardId).sort()).toEqual(
    ids.sort()
  );
  const empty = challengeBoard(undefined, april);
  expect(empty.inventory).toEqual([]);
  for (const item of empty.objectives) {
    expect(item).toMatchObject({
      startsAt: april,
      completedAt: null,
      remaining: item.target,
      current: 0,
    });
    expect(item.endsAt).toBe(
      april + (item.period === 'daily' ? 1 : item.period === 'weekly' ? 7 : 91) * day
    );
  }
  for (const item of challengeCatalog(april - 1).objectives) expect(item.endsAt).toBe(april);
  expect(
    challengeCatalog(Date.UTC(2024, 1, 29)).objectives.find(o => o.period === 'seasonal')?.endsAt
  ).toBe(april);
  expect(
    challengeCatalog(Date.UTC(2025, 11, 31)).objectives.find(o => o.period === 'seasonal')?.endsAt
  ).toBe(Date.UTC(2026, 0, 1));
});

test('late cash and event receipts stay in their original period and cannot double-unlock a cosmetic', () => {
  const s = newChallenges();
  const before = april - 100;
  expect(advanceChallenges(s, before, hand, before)?.cosmeticIds).toEqual(['regular']);
  expect(advanceChallenges(s, april, hand, april)?.cosmeticIds).toEqual([]);
  expect(advanceChallenges(s, before + 1, hand, april + 1)?.cosmeticIds).toEqual(['ember']);
  expect(advanceChallenges(s, before + 2, hand, april + 2)).toBeUndefined();
  expect(advanceChallenges(s, before, finish, april + 3)?.cosmeticIds).toEqual([
    'contender',
    'crown',
  ]);
  const view = challengeBoard(s, april + 4);
  expect(view.stars).toBe(5);
  expect(view.inventory.find(c => c.id === 'regular')?.unlockedAt).toBe(before);
  expect(view.objectives.find(o => o.id === 'daily-pots')).toMatchObject({
    current: 1,
    remaining: 1,
    completedAt: null,
  });
  expect(view.objectives.find(o => o.id === 'season-events')?.current).toBe(0);
  expect(view.objectives.find(o => o.id === 'weekly-days')?.current).toBe(1);
  expect(view.objectives.find(o => o.id === 'daily-deal')?.completedAt).toBe(april);
  const saved = JSON.stringify(s);
  for (const time of [april - 2 * day - 1, april + 90000])
    expect(advanceChallenges(s, time, hand, april)).toBeUndefined();
  expect(JSON.stringify(s)).toBe(saved);
});

test('repeat objectives grant stars, distinct dates count once and inventory persists with bounded period storage', () => {
  const s = newChallenges();
  const unlocked: string[] = [];
  for (let i = 0; i < 100; i++) {
    const now = april + i * day;
    for (let n = 0; n < 10; n++) {
      const event = advanceChallenges(s, now, hand, now);
      if (event) unlocked.push(...event.cosmeticIds);
    }
    const event = advanceChallenges(s, now, finish, now);
    if (event) unlocked.push(...event.cosmeticIds);
    const board = challengeBoard(s, now);
    if (i === 0) {
      expect(board.stars).toBe(5);
      expect(board.objectives.find(o => o.id === 'weekly-days')?.current).toBe(1);
      expect(board.nextMilestone?.stars).toBe(10);
    }
    if (i === 13) expect(board.objectives.every(o => o.completedAt !== null)).toBe(true);
    expect(Object.keys(s.periods).length).toBeLessThanOrEqual(7);
  }
  const board = challengeBoard(s, april + 300 * day);
  expect(board.stars).toBeGreaterThan(100);
  expect(board.nextMilestone).toBeNull();
  expect(board.objectives.every(o => o.current === 0)).toBe(true);
  expect(unlocked.sort()).toEqual(
    challengeCatalog(april)
      .cosmetics.map(c => c.id)
      .sort()
  );
  expect(board.inventory).toHaveLength(12);
});
