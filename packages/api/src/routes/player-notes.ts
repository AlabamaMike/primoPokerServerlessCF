import { Router, IRequest } from 'itty-router';
import { CreatePlayerNoteSchema, PlayerBlockedError, WorkerEnvironment } from '@primo-poker/shared';
import { PlayerNotesRepository, FriendRepository } from '@primo-poker/persistence';
import {
  createSuccessResponse as ok,
  createErrorResponse as error,
} from '../utils/response-helpers';

export const playerNotesRoutes = Router({ base: '/api/notes' });

async function notes(req: IRequest, env: WorkerEnvironment) {
  const uid = req.user?.userId;
  if (!uid) return error('Authentication required', 401, 'AUTH_REQUIRED');
  const subjectId = req.params?.subjectId;
  const repo = new PlayerNotesRepository(env.DB);
  const params = new URL(req.url).searchParams;
  const limit = Number(params.get('limit') ?? 50);
  const offset = Number(params.get('offset') ?? 0);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    return error('Invalid pagination', 400, 'INVALID_PAGINATION');
  try {
    if (req.method === 'POST' || req.method === 'PUT') {
      const body = await req.json<Record<string, unknown>>().catch(() => null);
      if (typeof body?.note === 'string' && body.note.length > 1000)
        return Response.json(
          {
            success: false,
            error: {
              code: 'NOTE_TOO_LONG',
              field: 'note',
              limit: 1000,
              message: 'Note must be at most 1000 characters',
            },
          },
          { status: 400 }
        );
      const data = CreatePlayerNoteSchema.safeParse({
        ...body,
        subjectId: subjectId ?? body?.subjectId ?? body?.playerId,
      });
      if (!data.success || !data.data.note.trim() || data.data.subjectId === uid)
        return error('Invalid note or subject', 400, 'INVALID_NOTE');
      if (!(await new FriendRepository(env.DB).playerExists(data.data.subjectId)))
        return error('Player not found', 404, 'PLAYER_NOT_FOUND');
      return ok(await repo.createOrUpdateNote(uid, data.data), req.method === 'POST' ? 201 : 200);
    }
    if (subjectId) {
      const note = await repo.getNote(uid, subjectId);
      if (!note) return error('Note not found', 404, 'NOTE_NOT_FOUND');
      if (req.method !== 'DELETE') return ok(note);
      await repo.deleteNote(uid, subjectId);
      return ok({ message: 'Note deleted' });
    }
    if (new URL(req.url).pathname.endsWith('/search')) {
      const q = (params.get('q') ?? params.get('query') ?? '').trim();
      if (!q) return error('Search term required', 400, 'INVALID_SEARCH');
      return ok({ notes: await repo.searchNotes(uid, q, limit), query: q });
    }
    return ok({ notes: await repo.getNotesByAuthor(uid, limit, offset) });
  } catch (e) {
    if (e instanceof PlayerBlockedError) return error(e.message, 403, 'PLAYER_BLOCKED');
    return error('Note operation failed', 500, 'NOTE_FAILED');
  }
}
playerNotesRoutes.get('/', notes);
playerNotesRoutes.post('/', notes);
playerNotesRoutes.get('/search', notes);
playerNotesRoutes.get('/:subjectId', notes);
playerNotesRoutes.put('/:subjectId', notes);
playerNotesRoutes.delete('/:subjectId', notes);
