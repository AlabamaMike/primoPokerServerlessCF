import { socialPage } from './social-page';
import { syncSocial } from './social-sync';
import type { IRequest } from 'itty-router';
import type { WorkerEnvironment } from '@primo-poker/shared';
import { FriendRepository } from '@primo-poker/persistence';
import {
  createSuccessResponse as ok,
  createErrorResponse as error,
} from '../utils/response-helpers';

export async function directory(req: IRequest, env: WorkerEnvironment) {
  const uid = req.user?.userId;
  if (!uid) return error('Authentication required', 401, 'AUTH_REQUIRED');
  const db = env.DB;
  const url = new URL(req.url);
  const params = url.searchParams;
  try {
    if (req.method === 'GET' && url.pathname.endsWith('/search')) {
      const q = (params.get('q') ?? params.get('query') ?? params.get('search') ?? '').trim();
      const limit = Number(params.get('limit') ?? 20);
      if (q.length < 1 || q.length > 64 || !Number.isInteger(limit) || limit < 1 || limit > 50)
        return error('Invalid query or limit', 400, 'INVALID_SEARCH');
      const ns = (env as WorkerEnvironment & { PROFILE_DO: DurableObjectNamespace }).PROFILE_DO;
      const response = await ns.get(ns.idFromName('profiles')).fetch('http://internal/profiles');
      if (!response.ok) return error('Profiles unavailable', 503, 'PROFILES_UNAVAILABLE');
      const profiles = await response.json<
        Array<{
          playerId: string;
          displayName: string;
          isPublic: boolean;
          deletedAt?: string;
        }>
      >();
      const names = new Map(
        profiles.filter(p => p.isPublic && !p.deletedAt).map(p => [p.playerId, p.displayName])
      );
      const matches = [...names]
        .filter(([, name]) => name.toLowerCase().includes(q.toLowerCase()))
        .map(([id]) => id);
      // Apply block and self exclusions before LIMIT for both kinds of matches.
      const rows = await db
        .prepare(
          'SELECT id as playerId, username FROM players p WHERE id<>?1 AND ' +
            '(instr(lower(username),lower(?2))>0 OR id IN (SELECT value FROM json_each(?3))) ' +
            'AND NOT EXISTS(SELECT 1 FROM block_list WHERE ' +
            '(blocker_id=?1 AND blocked_id=p.id) OR (blocked_id=?1 AND blocker_id=p.id)) ' +
            'ORDER BY username COLLATE NOCASE, id LIMIT ?4'
        )
        .bind(uid, q, JSON.stringify(matches), limit)
        .all<{ playerId: string; username: string }>();
      return ok({
        players: rows.results.map(row => ({
          ...row,
          displayName: names.get(row.playerId) ?? row.username,
        })),
      });
    }
    if (req.method === 'GET') {
      const page = socialPage(params);
      if (!page) return error('Invalid pagination', 400, 'INVALID_PAGINATION');
      const rows = await db
        .prepare(
          `SELECT b.id, blocked_id as blockedId, username, reason, b.created_at as createdAt
        FROM block_list b JOIN players p ON b.blocked_id=p.id WHERE b.blocker_id=? ORDER BY b.id DESC LIMIT ? OFFSET ?`
        )
        .bind(uid,page.limit,page.offset)
        .all();
      return ok({ blocks: rows.results });
    }
    const body = await req.json<Record<string, unknown>>().catch(() => null);
    const id = req.params?.playerId ?? body?.blockedId ?? body?.playerId;
    if (typeof id !== 'string' || !id || id === uid)
      return error('Invalid player', 400, 'INVALID_PLAYER');
    if (req.method === 'DELETE') {
      const result = await db
        .prepare('DELETE FROM block_list WHERE blocker_id=? AND blocked_id=?')
        .bind(uid, id)
        .run();
      return result.meta.changes
        ? ok({ blockedId: id, blocked: false })
        : error('Block not found', 404, 'BLOCK_NOT_FOUND');
    }
    const reason = body?.reason ?? null;
    if (reason !== null && (typeof reason !== 'string' || reason.length > 500))
      return error('Invalid reason', 400, 'INVALID_BLOCK_REASON');
    if (!(await new FriendRepository(db).playerExists(id)))
      return error('Player not found', 404, 'PLAYER_NOT_FOUND');
    const changes=await db.batch([
      db
        .prepare('INSERT OR IGNORE INTO block_list (blocker_id,blocked_id,reason) VALUES (?,?,?)')
        .bind(uid, id, reason),
      db
        .prepare(
          'DELETE FROM friend_relationships WHERE (sender_id=?1 AND receiver_id=?2) OR (receiver_id=?1 AND sender_id=?2)'
        )
        .bind(uid, id),
      db.prepare(`SELECT g.id FROM community_games g JOIN friend_groups f ON f.id=g.circle
        JOIN group_people p ON p.circle=f.id WHERE g.state='open' AND
        ((f.owner=?1 AND p.player=?2) OR (f.owner=?2 AND p.player=?1))`).bind(uid,id),
      db.prepare(`DELETE FROM group_people WHERE
        (player=?1 AND circle IN (SELECT id FROM friend_groups WHERE owner=?2)) OR
        (player=?2 AND circle IN (SELECT id FROM friend_groups WHERE owner=?1))`).bind(uid,id),
    ]);
    const ns=env.GAME_TABLES;
    if(ns)await Promise.allSettled((changes[2]?.results??[]).map(async row=>{
      const res=await ns.get(ns.idFromName(String((row as {id:string}).id))).fetch('https://internal/club/refresh',{method:'POST'});
      await res.body?.cancel();
    }));
    await syncSocial(env, [uid, id]);
    return ok({ blockedId: id, blocked: true });
  } catch {
    return error('Directory operation failed', 500, 'DIRECTORY_FAILED');
  }
}
