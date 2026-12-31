import { storeStyles } from '@primo-poker/shared';
import { sendWallet, challengeBoard, challengeCatalog, cosmetics, progressionRules, progressionView } from '@primo-poker/persistence';
import { z } from 'zod';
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
function fields({ playerId, displayName, bio, avatarUrl, countryCode, isPublic, createdAt, updatedAt, featuredBadgeIds = [], equippedCosmetics = {title:null,frame:null} }: PlayerProfile) {
  return { playerId, displayName, bio, avatarUrl, countryCode, isPublic, createdAt, updatedAt, featuredBadgeIds, equippedCosmetics };
}

async function ownedStyles(req:AuthenticatedRequest,players:string[]){
  const env=req.env!,ns=env.WALLET_DO;
  const result=await sendWallet(ns.get(ns.idFromName('global-wallet')),
    new Request('https://wallet/wallet/economy',{method:'POST',body:JSON.stringify({action:'styles',players})}),env);
  if(!result.ok)throw Error('Styles unavailable');
  return (await result.json<{data:Record<string,string[]>}>()).data;
}

// Recheck refundable and expiring entitlements on every public and private read.
// A failed check hides only store styles, without disclosing account state.
async function visibleStyles(req:AuthenticatedRequest,profiles:PlayerProfile[]){
  const rows=profiles.map(fields);
  const players=rows.filter(p=>Object.values(p.equippedCosmetics).some(id=>storeStyles.some(c=>c.id===id))).map(p=>p.playerId);
  if(!players.length)return rows;
  const owned:Record<string,string[]>=await ownedStyles(req,players).catch(()=>({}));
  for(const row of rows){
    for(const slot of ['title','frame'] as const){
      const value=row.equippedCosmetics[slot];
      if(value&&storeStyles.some(c=>c.id===value)&&!owned[row.playerId]?.includes(value))
        row.equippedCosmetics[slot]=null;
    }
  }
  return rows;
}
function profileRead(data: Partial<PlayerProfile>) {
  return successResponse(data);
}

profileRoutes.get('/api/profiles/me', authenticateRequest, async (request: AuthenticatedRequest) => {
  const { userId, username } = request.user!;
  const response = await profileStore(request).fetch('http://internal/profile/' + userId);
  if (response.status === 404) {
    return profileRead({ playerId: userId, displayName: username, bio: '', isPublic: false, featuredBadgeIds: [], equippedCosmetics:{title:null,frame:null} });
  }
  if (!response.ok) return errorResponse('Failed to read profile', response.status);
  return profileRead((await visibleStyles(request,[await response.json<PlayerProfile>()]))[0]!);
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
  return successResponse((await visibleStyles(request,[await response.json<PlayerProfile>()]))[0]!);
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
  return successResponse(await visibleStyles(request,profiles.filter(p => p.isPublic === true && !p.deletedAt &&
      p.displayName.toLowerCase().includes(search))
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.playerId.localeCompare(b.playerId))
    .slice(offset, offset + limit)));
});

async function publicOnly(request: AuthenticatedRequest): Promise<Response | void> {
  const id = request.params?.playerId;
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) return errorResponse('Profile not found', 404, 'PROFILE_NOT_FOUND');
  const response = await profileStore(request).fetch('http://internal/profile/' + id + '?public=true');
  if (response.status === 404) return errorResponse('Profile not found', 404, 'PROFILE_NOT_FOUND');
  if (!response.ok) return errorResponse('Profile unavailable', response.status);
  const profile = await response.json<PlayerProfile>();
  if (profile.isPublic !== true || profile.deletedAt) return errorResponse('Profile not found', 404, 'PROFILE_NOT_FOUND');
  request.publicProfile = (await visibleStyles(request,[profile]))[0]!;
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

profileRoutes.get('/api/achievements', () => successResponse(progressionRules));

async function progressRecord(req:AuthenticatedRequest) {
  const lobby=req.env!.LOBBY_COORDINATOR;
  const response=await lobby.get(lobby.idFromName('main-lobby')).fetch('https://internal/progression',{
    method:'POST',body:JSON.stringify({player:req.user!.userId})
  });
  if(!response.ok)throw Error('Unavailable progression');
  return response.json<Parameters<typeof progressionView>[0]>();
}

type Progress = ReturnType<typeof progressionView>;
async function myProgress(req:AuthenticatedRequest):Promise<Progress>{
 const env=req.env!;
 const player=req.user!.userId;
 const [row,titles]=await Promise.all([
   progressRecord(req),
   env.DB.prepare(`SELECT count(*) seasonTitles,min(finalized) firstTitleAt FROM club_seasons
     WHERE finalized IS NOT NULL AND json_extract(standings,'$[0].playerId')=?`)
     .bind(player).first<Parameters<typeof progressionView>[1]>()
 ]);
 if(!titles)throw Error('Unavailable progression');
 return progressionView(row,titles);
}
const unavailable=()=>errorResponse('Progress temporarily unavailable',503,'PROGRESSION_UNAVAILABLE');

profileRoutes.get('/api/challenges', (req:IRequest) => new URL(req.url).search
  ? errorResponse('Challenges use the server clock',400,'INVALID_CHALLENGE_QUERY')
  : successResponse(challengeCatalog(Date.now())));

async function myChallenges(req:AuthenticatedRequest) {
  const row=await progressRecord(req);
  return challengeBoard(row.challenges,Date.now());
}

profileRoutes.get('/api/players/me/challenges', authenticateRequest, async (req:AuthenticatedRequest)=>{
  if(new URL(req.url).search)return errorResponse('No challenge filters supported',400,'INVALID_CHALLENGE_QUERY');
  try{return successResponse(await myChallenges(req))}catch{return unavailable()}
});

const cosmeticId=z.string().min(1).max(48).nullable();
const outfit=z.object({title:cosmeticId,frame:cosmeticId}).strict();
profileRoutes.put('/api/profiles/me/cosmetics',authenticateRequest,async(req:AuthenticatedRequest)=>{
  const parsed=outfit.safeParse(await req.json().catch(()=>null));
  if(!parsed.success || new URL(req.url).search)
    return errorResponse('Provide a title and frame ID or null for each slot',400,'INVALID_COSMETICS');
  const selected=parsed.data;
  for(const slot of ['title','frame'] as const){
    const id=selected[slot];
    if(id!==null && ![...cosmetics,...storeStyles].some(c=>c.id===id && c.slot===slot))
      return errorResponse('Unknown cosmetic for this slot',400,'INVALID_COSMETICS',slot);
  }
  try {
    // Validate both slots against the correct source before replacing either one.
    const ids=Object.values(selected).filter(id=>id!==null);
    if(ids.length){
      const player=req.user!.userId;
      const challenge=ids.filter(id=>cosmetics.some(c=>c.id===id));
      const inventory=challenge.length?(await myChallenges(req)).inventory:[];
      const styles=challenge.length===ids.length?[]:(await ownedStyles(req,[player]))[player]??[];
      if(ids.some(id=>!inventory.some(c=>c.id===id)&&!styles.includes(id)))
        return errorResponse('Earn this cosmetic before equipping it',409,'COSMETIC_LOCKED');
    }
    const res=await profileStore(req).fetch('https://internal/cosmetics/'+req.user!.userId,{
      method:'PUT',body:JSON.stringify(selected)
    });
    if(res.status===404)return errorResponse('Create a profile first',404,'PROFILE_NOT_FOUND');
    if(!res.ok)return unavailable();
    return successResponse(await res.json());
  }catch{return unavailable()}
});

profileRoutes.get('/api/players/me/progression',authenticateRequest,async (req:AuthenticatedRequest)=>{
 try{return successResponse(await myProgress(req))}catch{return unavailable()}
});

// Keep the original progress array contract, including ISO dates, for older clients.
profileRoutes.get('/api/profiles/me/achievement-progress',authenticateRequest,async (req:AuthenticatedRequest)=>{
 try{
  const {achievements}=await myProgress(req);
  return successResponse(achievements.map(a=>({...a,achievementId:a.id,
   category:a.target>1?'milestone':'gameplay',
   unlockedAt:a.unlockedAt===null?null:new Date(a.unlockedAt).toISOString()})));
 }catch{return unavailable()}
});
profileRoutes.get('/api/profiles/me/achievements',authenticateRequest,async (req:AuthenticatedRequest)=>{
 try{return successResponse((await myProgress(req)).achievements.filter(a=>a.unlocked))}
 catch{return unavailable()}
});

function featured(ids:string[]){
 return ids.flatMap(id=>progressionRules.achievements.filter(a=>a.id===id));
}
profileRoutes.get('/api/profiles/:playerId/achievements',publicOnly,(request:IRequest)=>
 successResponse(featured(request.publicProfile.featuredBadgeIds)));

const selection=z.object({badgeIds:z.array(z.string().min(1).max(64)).max(progressionRules.maxFeatured)}).strict();
profileRoutes.put('/api/profiles/me/badges',authenticateRequest,async(req:AuthenticatedRequest)=>{
 const parsed=selection.safeParse(await req.json().catch(()=>null));
 if(!parsed.success||new Set(parsed.data.badgeIds).size!==parsed.data.badgeIds.length)
   return errorResponse('Provide up to three distinct badge IDs',400,'INVALID_BADGES','badgeIds');
 const ids=parsed.data.badgeIds;
 if(featured(ids).length!==ids.length)return errorResponse('Unknown badge',400,'INVALID_BADGES','badgeIds');
 try{
  if(ids.length){
   const {achievements}=await myProgress(req);
   if(ids.some(id=>!achievements.some(a=>a.id===id&&a.unlocked)))
    return errorResponse('Earn the badge before featuring it',409,'BADGE_LOCKED','badgeIds');
  }
  const store=profileStore(req);
  const res=await store.fetch('https://internal/featured/'+req.user!.userId,{method:'PUT',body:JSON.stringify(ids)});
  if(res.status===404)return errorResponse('Create a profile first',404,'PROFILE_NOT_FOUND');
  if(!res.ok)return unavailable();
  return successResponse(await res.json());
 }catch{return unavailable()}
});
