import { z } from 'zod';
export const success = (data: unknown) =>
  Response.json({ success: true, data }, { headers: { 'Cache-Control': 'private, no-store' } });
export const failure = (
  status: number,
  message: string,
  code = String(status),
  field?: string,
  retryAfter?: number
) =>
  Response.json(
    { success: false, error: { code, message, field, retryAfter } },
    {
      status,
      headers: {
        ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}),
        'Cache-Control': 'private, no-store',
      },
    }
  );
const uuid = z.string().uuid();
const message = z.string().trim().min(1).max(2000);
const create = z
  .object({
    kind: z.enum(['support', 'report', 'appeal', 'investigation']),
    subject: z.string().trim().min(3).max(120),
    message,
    target: uuid.optional(),
    game: uuid.optional(),
  })
  .strict();
const feedback = z.object({
  category:z.enum(['bug','idea','experience']),
  area:z.enum(['lobby','table','tournament','club','wallet','account','other']),
  rating:z.number().int().min(1).max(5).optional(),
  subject:z.string().trim().min(3).max(100),
  message
}).strict();
const update = z
  .object({
    revision: z.number().int().min(1).max(10000),
    action: z.enum(['claim', 'release', 'reply', 'note', 'resolve', 'reopen']),
    message: message.optional(),
  })
  .strict();
type Agent = { staffId: string; role: string };
type Row = {
  id: string;
  owner: string;
  kind: string;
  subject: string;
  game: string | null;
  target: string | null;
  targetUsername: string | null;
  state: string;
  revision: number;
  assignee: string | null;
  updated: number;
  created: number;
};
const summary = `SELECT c.*,(SELECT username FROM players WHERE id=c.target) targetUsername,e.state,e.assignee,e.revision,e.created updated
 FROM support_cases c JOIN case_events e ON c.id=e.ticket
 WHERE e.revision=(SELECT max(revision) FROM case_events WHERE ticket=c.id)`;

// The immutable event sequence is also the optimistic lock. Internal notes
// and investigations never enter the player projection.
export async function cases(
  db: D1Database,
  req: Request,
  owner: string,
  agent?: Agent,
  restricted = false,
  onPublicUpdate?: (player: string, event: string) => Promise<void>,
  feedbackRelease?: string
) {
  const url = new URL(req.url),
    id = url.pathname.split('/')[agent ? 4 : 3];
  const now = Date.now(),
    staff = agent?.staffId ?? null;
  const write = req.method === 'POST';
  const body = write ? await req.json().catch(() => null) : null;
  const audit = (action: string, target: string) =>
    db
      .prepare(
        "INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome) VALUES(?,?,?,?,?,?,'','{}','read')"
      )
      .bind(crypto.randomUUID(), now, staff, agent?.role ?? '', action, target);
  if (agent) await audit('cases', id ?? '').run();
  if (!write && req.method !== 'GET') return failure(405, 'Method not allowed');
  if (write && !id) {
    const submission = feedbackRelease ? feedback.safeParse(body) : undefined;
    if(submission && !submission.success)
      return failure(400,'Invalid feedback','INVALID_FEEDBACK',String(submission.error.issues[0]?.path[0]??'body'));
    const f=submission?.data;
    const data = create.safeParse(f ? {
      kind:'support', subject:'['+f.category+'/'+f.area+'] '+f.subject, message:f.message
    } : body);
    if (!data.success) return failure(400, 'Invalid case');
    const { kind, subject, message: text, target, game } = data.data;
    if ((kind === 'investigation') !== !!agent || (restricted && kind !== 'appeal'))
      return failure(403, 'Invalid case type');
    if ((kind === 'report' || agent) && (!target || target === owner))
      return failure(400, 'A different player is required');
    if (target && !(await db.prepare('SELECT 1 FROM players WHERE id=?').bind(target).first()))
      return failure(404, 'Player not found');
    const ticket = crypto.randomUUID(),
      player = agent ? target! : owner;
    const created = await db.batch([
      db
        .prepare(
          `INSERT INTO support_cases SELECT ?,?,?,?,?,?,? WHERE ?=1 OR
      (SELECT count(*) FROM support_cases WHERE owner=? AND created>? AND kind!='investigation')<10`
        )
        .bind(
          ticket,
          player,
          kind,
          subject,
          target ?? null,
          game ?? null,
          now,
          Number(!!agent),
          player,
          now - 86400000
        ),
      db
        .prepare(
          "INSERT INTO case_events SELECT id,1,?,?,?,'open',?,? FROM support_cases WHERE id=?"
        )
        .bind(now, staff, staff, text, Number(!!agent), ticket),
      ...(f ? [db.prepare(`INSERT INTO beta_feedback(ticket,category,area,rating,release,created)
        SELECT id,?,?,?,?,created FROM support_cases WHERE id=?`)
        .bind(f.category,f.area,f.rating??null,feedbackRelease,ticket)] : []),
    ]);
    if (created[0]?.meta.changes) return success({ id: ticket, revision: 1, state: 'open' });
    const oldest = await db
      .prepare(
        "SELECT MIN(created) oldest FROM support_cases WHERE owner=? AND created>? AND kind!='investigation'"
      )
      .bind(player, now - 86400000)
      .first<number>('oldest');
    const retry = Math.max(1, Math.ceil((Number(oldest ?? now) + 86400000 - now) / 1000));
    return failure(429, 'Daily case limit reached', 'DAILY_CASE_LIMIT', undefined, retry);
  }
  const limit = Number(url.searchParams.get('limit') ?? 20),
    offset = Number(url.searchParams.get('offset') ?? 0);
  const filter = url.searchParams.get('id') ?? '';
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 1000000 ||
    (id && !uuid.safeParse(id).success) ||
    (filter && !uuid.safeParse(filter).success)
  )
    return failure(400, 'Invalid case query');
  const result = await db
    .prepare(
      summary +
        (agent ? '' : " AND c.owner=? AND c.kind!='investigation'") +
        (id ? ' AND c.id=?' : filter ? ' AND (c.owner=? OR c.target=? OR c.id=?)' : '') +
        ' ORDER BY updated DESC,c.id LIMIT ? OFFSET ?'
    )
    .bind(
      ...(agent ? [] : [owner]),
      ...(id ? [id] : filter ? [filter, filter, filter] : []),
      id ? 1 : limit + 1,
      id ? 0 : offset
    )
    .all<Row>();
  const display = (r: Row) =>
    agent
      ? r
      : {
          id: r.id,
          kind: r.kind,
          subject: r.subject,
          game: r.game,
          ...(r.kind === 'report' ? { target: r.target, targetUsername: r.targetUsername } : {}),
          state: r.state,
          created: r.created,
          revision: r.revision,
          updated: r.updated,
        };
  if (!id) {
    const hasMore = result.results.length > limit;
    return Response.json(
      {
        success: true,
        data: result.results.slice(0, limit).map(display),
        pagination: { limit, offset, hasMore, nextOffset: hasMore ? offset + limit : null },
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  }
  const row = result.results[0];
  if (!row || (restricted && row.kind !== 'appeal')) return failure(404, 'Case not found');
  if (!write) {
    const events = await db
      .prepare(
        `SELECT revision,created,state,message,${agent ? 'staff,assignee,internal' : "CASE WHEN staff IS NULL THEN 'player' ELSE 'support' END author"}
      FROM case_events WHERE ticket=? AND revision<=? ${agent ? '' : 'AND internal=0'} ORDER BY revision`
      )
      .bind(id, row.revision)
      .all();
    return success({ ...display(row), events: events.results });
  }
  const parsed = update.safeParse(body);
  if (!parsed.success) return failure(400, 'Invalid case update');
  const { action, revision, message: text } = parsed.data;
  if (!agent && action !== 'reply' && action !== 'reopen') return failure(403, 'Staff only');
  if (agent && row.assignee && row.assignee !== staff && agent.role !== 'admin')
    return failure(409, 'Assigned to another operator');
  if (revision !== row.revision || (row.state === 'resolved') !== (action === 'reopen'))
    return failure(409, 'Refresh this case');
  if (!text && !['claim', 'release'].includes(action)) return failure(400, 'Message required');
  if (revision >= 200) return failure(409, 'Case history full');
  const internal = ['claim', 'release', 'note'].includes(action) || row.kind === 'investigation';
  const next = action === 'resolve' ? 'resolved' : action === 'reopen' ? 'open' : row.state;
  const assignee = action === 'release' ? null : action === 'claim' ? staff : row.assignee;
  const inserted = await db
    .prepare(
      'INSERT INTO case_events VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(ticket,revision) DO NOTHING'
    )
    .bind(id, revision + 1, now, staff, assignee, next, text ?? action, Number(internal))
    .run();
  if (inserted.meta.changes && agent && !internal)
    await onPublicUpdate?.(row.owner, id + ':' + (revision + 1));
  return inserted.meta.changes
    ? success({ id, revision: revision + 1, state: next })
    : failure(409, 'Refresh this case');
}
