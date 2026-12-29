import { ProfileNotFoundError, ProfileAlreadyExistsError } from '@primo-poker/shared';
import { z } from 'zod';

export interface PlayerProfile {
  playerId: string;
  displayName: string;
  bio: string;
  avatarUrl?: string | undefined;
  countryCode?: string | undefined;
  isPublic: boolean;
  statistics?: ProfileStatistics | undefined;
  achievements?: Achievement[] | undefined;
  featuredBadgeIds?: string[] | undefined;
  equippedCosmetics?: { title: string | null; frame: string | null } | undefined;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
}

export interface ProfileStatistics {
  totalGamesPlayed: number;
  totalWinnings: number;
  biggestPot: number;
  favoriteGameType: string;
  winRate: number;
}

export interface Achievement {
  id: string;
  name: string;
  description: string;
  unlockedAt: Date;
  rarity: 'common' | 'rare' | 'epic' | 'legendary';
}

// Zod validation schemas
export const ProfileStatisticsSchema = z.object({
  totalGamesPlayed: z.number().int().nonnegative(),
  totalWinnings: z.number().nonnegative(),
  biggestPot: z.number().nonnegative(),
  favoriteGameType: z.string(),
  winRate: z.number().min(0).max(100)
});

export const AchievementSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(50),
  description: z.string().min(1).max(200),
  unlockedAt: z.date(),
  rarity: z.enum(['common', 'rare', 'epic', 'legendary'])
});

// Assigned ISO 3166-1 alpha-2 codes. A two-letter pattern also admits reserved codes.
const countries = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(' '));
const country = z.string().refine(code => countries.has(code), {
  message: 'Country code must be a valid ISO 3166-1 alpha-2 code'
});
const avatar = z.string().url().regex(/^https?:\/\//i);
const clear = z.union([z.null(),z.literal('')]).transform(() => null);

export const CreateProfileDataSchema = z.object({
  playerId: z.string().uuid(),
  displayName: z.string().trim().min(3).max(20).regex(/^[a-zA-Z0-9_ -]+$/, {
    message: 'Display name can only contain letters, numbers, spaces, underscores, and hyphens'
  }),
  bio: z.string().max(500).optional(),
  avatarUrl: avatar.optional(),
  countryCode: country.optional(),
  isPublic: z.boolean()
});

export const UpdateProfileDataSchema = z.object({
  displayName: z.string().trim().min(3).max(20).regex(/^[a-zA-Z0-9_ -]+$/, {
    message: 'Display name can only contain letters, numbers, spaces, underscores, and hyphens'
  }).optional(),
  bio: z.string().max(500).optional(),
  avatarUrl: avatar.or(clear).optional(),
  countryCode: country.or(clear).optional(),
  isPublic: z.boolean().optional()
});

export interface CreateProfileData {
  playerId: string;
  displayName: string;
  bio?: string;
  avatarUrl?: string | undefined;
  countryCode?: string | undefined;
  isPublic: boolean;
}

export interface UpdateProfileData {
  displayName?: string;
  bio?: string;
  avatarUrl?: string | null | undefined;
  countryCode?: string | null | undefined;
  isPublic?: boolean;
}

export interface PublicPlayerProfile {
  playerId: string;
  displayName: string;
  bio?: string;
  avatarUrl?: string | undefined;
  countryCode?: string | undefined;
  isPublic: boolean;
  statistics?: ProfileStatistics | undefined;
  achievements?: Achievement[] | undefined;
  featuredBadgeIds?: string[] | undefined;
  equippedCosmetics?: { title: string | null; frame: string | null } | undefined;
}

/**
 * Manages player profiles including CRUD operations, privacy settings,
 * and public profile views. Validates all input data using Zod schemas.
 */
export class ProfileManager {
  protected profiles: Map<string, PlayerProfile> = new Map();

  /**
   * Creates a new player profile after validation.
   * 
   * @param data - Profile creation data
   * @returns The created player profile
   * @throws {ProfileAlreadyExistsError} If profile already exists
   * @throws {ValidationError} If data validation fails
   */
  async createProfile(data: CreateProfileData): Promise<PlayerProfile> {
    // Validate input data
    const validatedData = CreateProfileDataSchema.parse(data);
    if (this.profiles.has(validatedData.playerId) && !this.profiles.get(validatedData.playerId)?.deletedAt) {
      throw new ProfileAlreadyExistsError(`Profile already exists for player ${validatedData.playerId}`);
    }

    const now = new Date();
    const profile: PlayerProfile = {
      playerId: validatedData.playerId,
      displayName: validatedData.displayName,
      bio: validatedData.bio || '',
      avatarUrl: validatedData.avatarUrl,
      countryCode: validatedData.countryCode,
      isPublic: validatedData.isPublic,
      createdAt: now,
      updatedAt: now
    };

    this.profiles.set(validatedData.playerId, profile);
    return profile;
  }

  /**
   * Retrieves a player profile.
   * 
   * @param playerId - The player ID to retrieve
   * @returns The player profile
   * @throws {ProfileNotFoundError} If profile not found or deleted
   */
  async getProfile(playerId: string): Promise<PlayerProfile> {
    const profile = this.profiles.get(playerId);
    if (!profile || profile.deletedAt) {
      throw new ProfileNotFoundError(`Profile not found for player ${playerId}`);
    }
    return profile;
  }

  /**
   * Updates an existing player profile after validation.
   * 
   * @param playerId - The player ID to update
   * @param data - Update data (partial)
   * @returns The updated player profile
   * @throws {ProfileNotFoundError} If profile doesn't exist
   * @throws {ValidationError} If data validation fails
   */
  async updateProfile(playerId: string, data: UpdateProfileData): Promise<PlayerProfile> {
    const profile = await this.getProfile(playerId);
    
    // Validate update data
    const validatedData = UpdateProfileDataSchema.parse(data);
    const { displayName, bio, avatarUrl, countryCode, isPublic } = validatedData;
    
    if (avatarUrl === null) delete profile.avatarUrl;
    if (countryCode === null) delete profile.countryCode;
    Object.assign(profile, {
      ...(displayName !== undefined && { displayName }),
      ...(bio !== undefined && { bio }),
      ...(avatarUrl != null && { avatarUrl }),
      ...(countryCode != null && { countryCode }),
      ...(isPublic !== undefined && { isPublic }),
      updatedAt: new Date()
    });

    return profile;
  }

  /**
   * Soft deletes a player profile.
   * 
   * @param playerId - The player ID to delete
   * @throws {ProfileNotFoundError} If profile not found
   */
  async deleteProfile(playerId: string): Promise<void> {
    const profile = await this.getProfile(playerId);
    profile.deletedAt = new Date();
  }

  /**
   * Lists all active (non-deleted) profiles.
   * 
   * @returns Array of active player profiles
   */
  async listProfiles(): Promise<PlayerProfile[]> {
    return Array.from(this.profiles.values())
      .filter(profile => !profile.deletedAt);
  }

  /**
   * Gets a public view of a player profile, respecting privacy settings.
   * 
   * @param playerId - The player ID to retrieve
   * @returns Public profile with privacy-filtered data
   * @throws {ProfileNotFoundError} If profile not found
   */
  async getPublicProfile(playerId: string): Promise<PublicPlayerProfile> {
    const profile = await this.getProfile(playerId);
    
    const publicProfile: PublicPlayerProfile = {
      playerId: profile.playerId,
      displayName: profile.displayName,
      isPublic: profile.isPublic,
      avatarUrl: profile.avatarUrl
    };

    // Only include sensitive fields if profile is public
    if (profile.isPublic) {
      publicProfile.bio = profile.bio;
      publicProfile.countryCode = profile.countryCode;
      publicProfile.statistics = profile.statistics;
      publicProfile.achievements = profile.achievements;
      publicProfile.featuredBadgeIds = profile.featuredBadgeIds;
      publicProfile.equippedCosmetics = profile.equippedCosmetics;
    }

    return publicProfile;
  }
}