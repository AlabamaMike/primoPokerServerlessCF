import { z } from 'zod';
export const TournamentTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(50),
    gameType: z.enum(['texas_holdem', 'omaha']).default('texas_holdem'),
    bettingStructure: z.enum(['no_limit', 'pot_limit']).default('no_limit'),
    buyIn: z.number().int().min(10).max(50000),
    maxPlayers: z.number().int().min(2).max(36).default(6),
    seatsPerTable: z.number().int().min(3).max(9).default(9),
    minPlayers: z.number().int().min(2).max(36).default(2),

    prizePercentages: z.array(z.number().int().min(1).max(100)).min(1).max(36).default([100]),
    bigBlind: z.number().int().min(2).default(2),
    handsPerLevel: z.number().int().min(1).max(100).default(5),
    timeBank: z.number().int().min(5).max(120).default(30),
  })
  .strict();
const label = z.string().trim().min(1).max(50);
const points = z.number().int().min(0).max(10000);
export const SeasonSchema = z
  .object({
    league: label,
    name: label,
    templateId: z.string().uuid(),
    schedule: z
      .object({
        frequency: z.enum(['weekly', 'biweekly', 'monthly']),
        timeZone: z.string().min(1).max(80),
        firstLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/),
        endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })
      .strict(),
    scoring: z
      .object({
        participation: points.default(1),
        byPlace: z.array(points).min(1).max(36).default([10, 6, 3]),
        perOpponentBeaten: points.default(0),
      })
      .strict()
      .default({}),
  })
  .strict();
