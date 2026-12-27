import { createSuccessResponse as successResponse, createErrorResponse as errorResponse } from '../utils/response-helpers';
import { IRequest, Router } from 'itty-router';
import { 
  RandomUtils,
  WorkerEnvironment
} from '@primo-poker/shared';
import { logger } from '@primo-poker/core';
import { AuthenticationManager, TokenPayload } from '@primo-poker/security';
import { 
  CreateProfileDataSchema, 
  UpdateProfileDataSchema,
  PlayerProfile,
  ProfileCacheManager,
  createErrorResponse,
  createSuccessResponse,
  extractCorrelationId,
  ProfileErrorCode,
  withErrorHandling
} from '@primo-poker/profiles';

// Extended request interface with authentication
interface AuthenticatedRequest extends IRequest {
  user?: TokenPayload;
  env?: WorkerEnv;
}

type WorkerEnv = WorkerEnvironment & {
  PROFILE_DO: DurableObjectNamespace;
  AVATAR_BUCKET: R2Bucket;
  MAX_AVATAR_SIZE?: string;
  CDN_BASE_URL?: string;
};

export const profileRoutes = Router();

// Initialize cache manager
const cacheManager = new ProfileCacheManager({
  publicProfileTtl: 3600, // 1 hour for public profiles
  privateProfileTtl: 60,  // 1 minute for private profiles
  cacheControl: {
    public: true,
    private: false,
    sMaxAge: 3600,
    staleWhileRevalidate: 86400
  }
});

async function authenticateRequest(request: AuthenticatedRequest): Promise<Response | void> {
  const auth = request.headers.get('Authorization');
  if (!auth?.startsWith('Bearer ') || !request.env?.JWT_SECRET) {
    return errorResponse('Authentication required', 401);
  }
  const manager = new AuthenticationManager(request.env.JWT_SECRET, request.env.DB);
  const result = await manager.verifyAccessToken(auth.slice(7));
  if (!result.valid || !result.payload) return errorResponse('Invalid access token', 401);
  request.user = result.payload;
}

function profileStore(request: AuthenticatedRequest) {
  const ns = request.env!.PROFILE_DO;
  return ns.get(ns.idFromName('profiles'));
}

// Never include internal version data, session information, or account fields.
function fields({ playerId, displayName, bio, avatarUrl, countryCode, isPublic, createdAt, updatedAt }: PlayerProfile) {
  return { playerId, displayName, bio, avatarUrl, countryCode, isPublic, createdAt, updatedAt };
}

function profileRead(data: Partial<PlayerProfile>) {
  return successResponse(data);
}

profileRoutes.get('/api/profiles/me', authenticateRequest, async (request: AuthenticatedRequest) => {
  const { userId, username } = request.user!;
  const response = await profileStore(request).fetch('http://internal/profile/' + userId);
  if (response.status === 404) {
    return profileRead({ playerId: userId, displayName: username, bio: '', isPublic: false });
  }
  if (!response.ok) return errorResponse('Failed to read profile', response.status);
  return profileRead(fields(await response.json<PlayerProfile>()));
});

profileRoutes.put('/api/profiles/me', authenticateRequest, async (request: AuthenticatedRequest) => {
  const { userId, username } = request.user!;
  const parsed = UpdateProfileDataSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || !Object.keys(parsed.data).length) return Response.json({
    success: false, error: { code: 'INVALID_PROFILE', message: 'Invalid profile data',
      fields: parsed.success ? { profile: ['Provide at least one field'] } : parsed.error.flatten().fieldErrors }
  }, { status: 400 });
  const store = profileStore(request);
  const url = 'http://internal/profile/' + userId;
  const current = await store.fetch(url);
  const create = current.status === 404;
  if (!create && !current.ok) return errorResponse('Failed to read profile', current.status);
  const data = create ? {
    playerId: userId, displayName: username, isPublic: false,
    ...Object.fromEntries(Object.entries(parsed.data).filter(([,value]) => value !== null))
  } : parsed.data;
  if (create && !CreateProfileDataSchema.safeParse(data).success) return errorResponse('Invalid profile data');
  const response = await store.fetch(create ? 'http://internal/profile' : url, {
    method: create ? 'POST' : 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!response.ok) return errorResponse('Failed to save profile', response.status);
  return successResponse(fields(await response.json<PlayerProfile>()));
});

profileRoutes.delete('/api/profiles/me', authenticateRequest, async (request: AuthenticatedRequest) => {
  const response = await profileStore(request).fetch('http://internal/profile/' + request.user!.userId, {
    method: 'DELETE'
  });
  if (!response.ok && response.status !== 404) return errorResponse('Failed to delete profile', response.status);
  return new Response(null, { status: 204 });
});

profileRoutes.get('/api/profiles', async (request: AuthenticatedRequest) => {
  const query = new URL(request.url).searchParams;
  const search = (query.get('search') ?? query.get('q') ?? '').trim().toLowerCase();
  const limit = Number(query.get('limit') ?? 50);
  const offset = Number(query.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    return errorResponse('Invalid pagination');
  }
  const response = await profileStore(request).fetch('http://internal/profiles');
  if (!response.ok) return errorResponse('Failed to read profiles', response.status);
  const profiles = await response.json<PlayerProfile[]>();
  return successResponse(profiles.filter(p => p.isPublic === true && !p.deletedAt &&
      p.displayName.toLowerCase().includes(search))
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.playerId.localeCompare(b.playerId))
    .slice(offset, offset + limit).map(fields));
});

async function publicOnly(request: AuthenticatedRequest): Promise<Response | void> {
  const id = request.params?.playerId;
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) return errorResponse('Profile not found', 404);
  const response = await profileStore(request).fetch('http://internal/profile/' + id + '?public=true');
  if (!response.ok) return errorResponse('Profile unavailable', response.status);
  const profile = await response.json<PlayerProfile>();
  if (profile.isPublic !== true || profile.deletedAt) return errorResponse('Profile not found', 404);
  request.publicProfile = fields(profile);
}

profileRoutes.get('/api/profiles/:playerId', publicOnly, (request: IRequest) => profileRead(request.publicProfile));

// Upload avatar with enhanced validation
profileRoutes.post('/api/profiles/me/avatar', authenticateRequest, withErrorHandling(async (request: AuthenticatedRequest) => {
  const correlationId = extractCorrelationId(request);
  logger.setContext({ correlationId, operation: 'uploadAvatar' });

  if (!request.user || !request.env?.PROFILE_DO) {
    return createErrorResponse(
      ProfileErrorCode.SERVICE_UNAVAILABLE,
      'Not authenticated or service unavailable',
      correlationId
    );
  }

  if (!request.env.AVATAR_BUCKET) return errorResponse('Avatar uploads unavailable', 503);
  const contentType = request.headers.get('Content-Type');
  if (!contentType?.includes('multipart/form-data')) {
    return createErrorResponse(
      ProfileErrorCode.AVATAR_INVALID_FORMAT,
      'Invalid content type. Expected multipart/form-data',
      correlationId
    );
  }

  const formData = await request.formData();
  const file = formData.get('avatar') as File | string | null;

  if (!file || typeof file === 'string') {
    return createErrorResponse(
      ProfileErrorCode.AVATAR_UPLOAD_FAILED,
      'No avatar file provided',
      correlationId
    );
  }

  // Check file size
  const maxSize = parseInt(request.env.MAX_AVATAR_SIZE || '5242880'); // 5MB default
  if (file.size > maxSize) {
    return createErrorResponse(
      ProfileErrorCode.AVATAR_TOO_LARGE,
      `File size exceeds maximum allowed size of ${maxSize} bytes`,
      correlationId,
      { size: file.size, maxSize }
    );
  }

  try {
    // Forward to profile DO
    const profileDO = request.env.PROFILE_DO.idFromName('profiles');
    const profileObj = request.env.PROFILE_DO.get(profileDO);

    const uploadFormData = new FormData();
    uploadFormData.append('avatar', file);

    const response = await profileObj.fetch(
      `http://internal/profile/${request.user.userId}/avatar`,
      {
        method: 'POST',
        body: uploadFormData
      }
    );

    if (!response.ok) {
      const error = await response.text();
      return errorResponse(error || 'Failed to upload avatar', response.status);
    }

    const result = await response.json();
    
    // Invalidate profile cache after avatar update
    await cacheManager.invalidateProfile(request.user.userId);
    
    return createSuccessResponse(result, correlationId);
  } catch (error: any) {
    logger.error('Upload avatar error', error);
    return createErrorResponse(
      ProfileErrorCode.AVATAR_UPLOAD_FAILED,
      error.message || 'Failed to upload avatar',
      correlationId,
      error
    );
  } finally {
    logger.clearContext();
  }
}, 'uploadAvatar'));

// Get player statistics with caching
profileRoutes.get('/api/profiles/:playerId/statistics', publicOnly, withErrorHandling(async (request: AuthenticatedRequest) => {
  const correlationId = extractCorrelationId(request);
  logger.setContext({ correlationId, operation: 'getPlayerStatistics' });

  const playerId = request.params?.playerId;
  if (!playerId || !request.env?.PROFILE_DO) {
    return createErrorResponse(
      ProfileErrorCode.PROFILE_INVALID_DATA,
      'Invalid request',
      correlationId
    );
  }

  const profileDO = request.env.PROFILE_DO.idFromName('profiles');
  const profileObj = request.env.PROFILE_DO.get(profileDO);

  const response = await profileObj.fetch(
    `http://internal/statistics/player/${playerId}`,
    { method: 'GET' }
  );

  if (!response.ok) {
    const error = await response.text();
    return createErrorResponse(
      ProfileErrorCode.STATISTICS_NOT_FOUND,
      error || 'Statistics not found',
      correlationId
    );
  }

  const stats = await response.json();
  return createSuccessResponse(stats, correlationId, cacheManager.getCacheHeaders(true));
}, 'getPlayerStatistics'));

// Get player session history
profileRoutes.get('/api/profiles/:playerId/sessions', publicOnly, async (request: AuthenticatedRequest) => {
  const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
  logger.setContext({ correlationId, operation: 'getSessionHistory' });

  try {
    const playerId = request.params?.playerId;
    if (!playerId || !request.env?.PROFILE_DO) {
      return errorResponse('Invalid request', 400);
    }

    const url = new URL(request.url);
    const limit = url.searchParams.get('limit') || '20';

    const profileDO = request.env.PROFILE_DO.idFromName('profiles');
    const profileObj = request.env.PROFILE_DO.get(profileDO);

    const response = await profileObj.fetch(
      `http://internal/statistics/sessions/${playerId}?limit=${limit}`,
      { method: 'GET' }
    );

    if (!response.ok) {
      const error = await response.text();
      return errorResponse(error || 'Sessions not found', response.status);
    }

    const sessions = await response.json();
    return successResponse(sessions);
  } catch (error) {
    logger.error('Get sessions error', error);
    return errorResponse('Failed to fetch sessions', 500);
  } finally {
    logger.clearContext();
  }
});

// Get player achievements
profileRoutes.get('/api/profiles/:playerId/achievements', publicOnly, async (request: AuthenticatedRequest) => {
  const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
  logger.setContext({ correlationId, operation: 'getPlayerAchievements' });

  try {
    const playerId = request.params?.playerId;
    if (!playerId || !request.env?.PROFILE_DO) {
      return errorResponse('Invalid request', 400);
    }

    const profileDO = request.env.PROFILE_DO.idFromName('profiles');
    const profileObj = request.env.PROFILE_DO.get(profileDO);

    const response = await profileObj.fetch(
      `http://internal/achievements/player/${playerId}`,
      { method: 'GET' }
    );

    if (!response.ok) {
      const error = await response.text();
      return errorResponse(error || 'Achievements not found', response.status);
    }

    const achievements = await response.json();
    return successResponse(achievements);
  } catch (error) {
    logger.error('Get achievements error', error);
    return errorResponse('Failed to fetch achievements', 500);
  } finally {
    logger.clearContext();
  }
});

// Get achievement progress
profileRoutes.get('/api/profiles/me/achievement-progress', authenticateRequest, async (request: AuthenticatedRequest) => {
  const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
  logger.setContext({ correlationId, operation: 'getMyAchievementProgress' });

  try {
    if (!request.user || !request.env?.PROFILE_DO) {
      return errorResponse('Not authenticated or service unavailable', 401);
    }

    const profileDO = request.env.PROFILE_DO.idFromName('profiles');
    const profileObj = request.env.PROFILE_DO.get(profileDO);

    const response = await profileObj.fetch(
      `http://internal/achievements/progress/${request.user.userId}`,
      { method: 'GET' }
    );

    if (!response.ok) {
      const error = await response.text();
      return errorResponse(error || 'Progress not found', response.status);
    }

    const progress = await response.json();
    return successResponse(progress);
  } catch (error) {
    logger.error('Get achievement progress error', error);
    return errorResponse('Failed to fetch progress', 500);
  } finally {
    logger.clearContext();
  }
});

// Get global achievement statistics
profileRoutes.get('/api/achievements/stats', async (request: AuthenticatedRequest) => {
  const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
  logger.setContext({ correlationId, operation: 'getAchievementStats' });

  try {
    if (!request.env?.PROFILE_DO) {
      return errorResponse('Service unavailable', 503);
    }

    const profileDO = request.env.PROFILE_DO.idFromName('profiles');
    const profileObj = request.env.PROFILE_DO.get(profileDO);

    const response = await profileObj.fetch(
      `http://internal/achievements/stats`,
      { method: 'GET' }
    );

    if (!response.ok) {
      const error = await response.text();
      return errorResponse(error || 'Failed to fetch stats', response.status);
    }

    const stats = await response.json();
    return successResponse(stats);
  } catch (error) {
    logger.error('Get achievement stats error', error);
    return errorResponse('Failed to fetch stats', 500);
  } finally {
    logger.clearContext();
  }
});

// Note: Helper functions removed in favor of centralized error handling in profile-errors.ts