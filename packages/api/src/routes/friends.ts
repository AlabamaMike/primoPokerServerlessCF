import { socialPage } from './social-page';
import { z } from 'zod';
import { syncSocial } from './social-sync';
import { Router, IRequest } from 'itty-router';
import {
  SendFriendRequestSchema,
  FriendshipError,
  CannotBeFriendsWithSelfError,
  FriendRequestNotFoundError,
  PlayerBlockedError,
  WorkerEnvironment,
} from '@primo-poker/shared';
import { FriendRepository } from '@primo-poker/persistence';
import { socialRateLimiter } from '../middleware/rate-limiter';
import { createSuccessResponse, createErrorResponse } from '../utils/response-helpers';

const router = Router({ base: '/api/friends' });

// The parent router verifies the access token and its database session.
function authenticated(
  handler: (
    repo: FriendRepository,
    userId: string,
    request: IRequest,
    env: WorkerEnvironment
  ) => Promise<Response>
) {
  return async (request: IRequest, env: WorkerEnvironment = request.env) => {
    const userId = request.user?.userId;
    if (!userId) return createErrorResponse('Authentication required', 401);
    try {
      return await handler(new FriendRepository(env.DB), userId, request, env);
    } catch (error) {
      if (error instanceof CannotBeFriendsWithSelfError)
        return createErrorResponse(error.message, 400, 'INVALID_FRIEND');
      if (error instanceof FriendRequestNotFoundError)
        return createErrorResponse(error.message, 404, 'FRIEND_REQUEST_NOT_FOUND');
      if (error instanceof FriendshipError)
        return createErrorResponse(error.message, 409, 'FRIENDSHIP_CONFLICT');
      if (error instanceof PlayerBlockedError)
        return createErrorResponse(error.message, 403, 'PLAYER_BLOCKED');
      console.error('Friend operation failed', error);
      return createErrorResponse('Friend operation failed', 500);
    }
  };
}

router.post(
  '/request',
  socialRateLimiter.middleware(),
  authenticated(async (repo, userId, request, env) => {
    const parsed = SendFriendRequestSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !z.string().uuid().safeParse(parsed.data.receiverId).success)
      return createErrorResponse('Invalid receiverId', 400, 'INVALID_INPUT', 'receiverId');
    const { receiverId } = parsed.data;
    if (!(await repo.playerExists(receiverId)))
      return createErrorResponse('Player not found', 404, 'PLAYER_NOT_FOUND', 'receiverId');
    const created = await repo.sendFriendRequest(userId, receiverId);
    await syncSocial(env, [receiverId]);
    return createSuccessResponse(created, 201);
  })
);

for (const action of ['accept', 'reject', 'decline']) {
  router.post(
    '/:requestId/' + action,
    authenticated(async (repo, userId, request, env) => {
      const id = Number(request.params.requestId);
      if (!Number.isSafeInteger(id) || id <= 0)
        return createErrorResponse('Invalid request ID', 400, 'INVALID_INPUT', 'requestId');
      const sender = await env.DB.prepare(
        'SELECT sender_id FROM friend_relationships WHERE id=? AND receiver_id=?'
      )
        .bind(id, userId)
        .first<string>('sender_id');
      if (action === 'accept') await repo.acceptFriendRequest(id, userId);
      else await repo.rejectFriendRequest(id, userId);
      if (sender) await syncSocial(env, [sender, userId]);
      return createSuccessResponse({
        message:
          action === 'decline' ? 'Friend request declined' : 'Friend request ' + action + 'ed',
      });
    })
  );
}

function list(kind: 'friends' | 'sent' | 'incoming') {
  return authenticated(async (repo, userId, request, env) => {
    const page = socialPage(new URL(request.url).searchParams);
    if (!page) return createErrorResponse('Invalid pagination', 400, 'INVALID_PAGINATION');
    const rows =
      kind === 'friends'
        ? await repo.getFriends(userId, page.limit, page.offset)
        : await repo.getPendingRequests(userId, kind === 'sent', page.limit, page.offset);
    if (kind !== 'friends') for (const row of rows) row.isOnline = false;
    if (kind === 'friends' && rows.length) {
      const ns = env.LOBBY_COORDINATOR!;
      const response = await ns.get(ns.idFromName('main-lobby')).fetch('http://internal/presence');
      const online = new Set(await response.json<string[]>());
      const profiles = (env as WorkerEnvironment & { PROFILE_DO?: DurableObjectNamespace })
        .PROFILE_DO;
      const names = new Map<string, string>();
      if (profiles) {
        const result = await profiles
          .get(profiles.idFromName('profiles'))
          .fetch('https://internal/public-names', {
            method: 'POST',
            body: JSON.stringify(rows.map(row => row.userId)),
          })
          .catch(() => null);
        if (result?.ok)
          for (const [id, name] of await result.json<[string, string][]>()) names.set(id, name);
      }
      for (const row of rows) {
        row.isOnline = online.has(row.userId);
        row.displayName = names.get(row.userId) ?? row.username;
      }
    }
    return createSuccessResponse(kind === 'friends' ? { friends: rows } : { requests: rows });
  });
}
router.get('/', list('friends'));
router.get('/requests', list('incoming'));
for (const path of ['/requests/sent', '/requests/outgoing', '/outgoing', '/sent'])
  router.get(path, list('sent'));

router.delete(
  '/:friendId',
  authenticated(async (repo, userId, request, env) => {
    const id = request.params.friendId!;
    const pair = await env.DB.prepare(
      `SELECT id,sender_id,receiver_id,status FROM friend_relationships
        WHERE (sender_id=?1 OR receiver_id=?1) AND (CAST(id AS TEXT)=?2 OR sender_id=?2 OR receiver_id=?2)`
    )
      .bind(userId, id)
      .first<{ id: number; sender_id: string; receiver_id: string; status: string }>();
    await repo.removeFriend(userId, id);
    if (pair) await syncSocial(env, [pair.sender_id, pair.receiver_id], String(pair.id));
    return createSuccessResponse(
      pair?.status === 'pending'
        ? { message: 'Friend request withdrawn', outcome: 'withdrawn' }
        : { message: 'Friend removed', outcome: 'removed' }
    );
  })
);

export { router as friendRoutes };
