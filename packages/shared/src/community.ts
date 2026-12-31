import { z } from 'zod';
import { SeasonSchema, TournamentTemplateSchema } from './league';

const uuid = z.string().uuid();
const name = z.string().trim().min(3).max(50);
const revision = z.number().int().positive();
export const GroupSchema = z.object({ name }).strict();
export const GroupInviteSchema = z
  .object({
    playerIds: z.array(uuid).min(1).max(20),
    role: z.enum(['player', 'viewer']).default('player'),
  })
  .strict();
export const GroupReplySchema = z.object({ ticket: uuid }).strict();
export const NightSchema = z
  .object({
    groupId: uuid,
    name,
    schedule: SeasonSchema.shape.schedule.optional(),
    gameType: z.enum(['texas_holdem', 'omaha']).default('texas_holdem'),
    bettingStructure: z.enum(['no_limit', 'pot_limit']).default('no_limit'),
    maxPlayers: z.number().int().min(2).max(10).default(6),
    minBuyIn: z.number().int().min(10).max(50000).default(100),
    maxBuyIn: z.number().int().min(10).max(50000).default(500),
    bigBlind: z.number().int().min(2).max(50000).default(2),
    timeBank: z.number().int().min(5).max(120).default(30),
  })
  .strict();
export const CompetitionSchema = z
  .object({
    clubId: uuid,
    opponentId: uuid.optional(),
    tournament: TournamentTemplateSchema,
  })
  .strict();
export const GameRevisionSchema = z.object({ revision }).strict();
export const MoveNightSchema = z
  .object({
    revision,
    firstLocal: SeasonSchema.shape.schedule.shape.firstLocal,
    timeZone: SeasonSchema.shape.schedule.shape.timeZone,
  })
  .strict();
