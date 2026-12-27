import { Router, IRequest } from 'itty-router';
import {
  SendFriendRequestSchema, FriendshipError, CannotBeFriendsWithSelfError,
  FriendRequestNotFoundError, PlayerBlockedError, WorkerEnvironment
} from '@primo-poker/shared';
import { FriendRepository } from '@primo-poker/persistence';
import { socialRateLimiter } from '../middleware/rate-limiter';
import { createSuccessResponse, createErrorResponse } from '../utils/response-helpers';

const router = Router({ base: '/api/friends' });

// The parent router verifies the access token and its database session.
function authenticated(handler: (repo: FriendRepository, userId: string, request: IRequest) => Promise<Response>) {
  return async (request: IRequest, env: WorkerEnvironment) => {
    const userId = request.user?.userId;
    if (!userId) return createErrorResponse('Authentication required', 401);
    try {
      return await handler(new FriendRepository(env.DB), userId, request);
    } catch (error) {
      if (error instanceof CannotBeFriendsWithSelfError) return createErrorResponse(error.message, 400);
      if (error instanceof FriendRequestNotFoundError) return createErrorResponse(error.message, 404);
      if (error instanceof FriendshipError) return createErrorResponse(error.message, 409);
      if (error instanceof PlayerBlockedError) return createErrorResponse(error.message, 403);
      console.error('Friend operation failed', error);
      return createErrorResponse('Friend operation failed', 500);
    }
  };
}

router.post('/request', socialRateLimiter.middleware(), authenticated(async (repo, userId, request) => {
  const parsed = SendFriendRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || !parsed.data.receiverId.trim()) return createErrorResponse('Invalid receiverId');
  const { receiverId } = parsed.data;
  if (!await repo.playerExists(receiverId)) return createErrorResponse('Player not found', 404);
  return createSuccessResponse(await repo.sendFriendRequest(userId, receiverId), 201);
}));

for (const action of ['accept', 'reject']) {
  router.post('/:requestId/' + action, authenticated(async (repo, userId, request) => {
    const id = Number(request.params.requestId);
    if (!Number.isSafeInteger(id) || id <= 0) return createErrorResponse('Invalid request ID');
    if (action === 'accept') await repo.acceptFriendRequest(id, userId);
    else await repo.rejectFriendRequest(id, userId);
    return createSuccessResponse({ message: 'Friend request ' + action + 'ed' });
  }));
}

router.get('/', authenticated(async (repo, userId) =>
  createSuccessResponse({ friends: await repo.getFriends(userId) })));

router.get('/requests', authenticated(async (repo, userId) =>
  createSuccessResponse({ requests: await repo.getPendingRequests(userId) })));

router.delete('/:friendId', authenticated(async (repo, userId, request) => {
  await repo.removeFriend(userId, request.params.friendId);
  return createSuccessResponse({ message: 'Friend removed' });
}));

export { router as friendRoutes };
