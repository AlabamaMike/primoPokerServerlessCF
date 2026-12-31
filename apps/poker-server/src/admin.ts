import {staffControl,staffStatus,releaseHold,deliveryDrill} from './staff-alerts';
import { liveHealth } from './ops-health';
import {staffEconomy} from './economy';
import {campaignAdmin} from './acquisition';
import { launchReview } from './launch-review';
import {analytics,range,isoDay} from './analytics';
import {launchAdmin} from './launch-admin';
import {readLaunch} from '@primo-poker/persistence';
import { rehearse } from './restore-rehearsal';
import { calibration } from './integrity-calibration';
import { policy as integrityPolicy } from './integrity-signals';
import { staffClubs } from './clubs';
import { broadcast, broadcastSchema, signal } from './inbox';
import { notify } from './mail';
import { cases } from './cases';
import { mfa } from './mfa';
import { staffSession } from './staff-session';
import { sendWallet } from '@primo-poker/persistence';
import { z } from 'zod';

import { checkpoint, report } from './operations';
import { policySchema } from './costs';
export interface StaffEnv {
  EMAIL?: SendEmail;
  DATABASE_ENCRYPTION_KEY: string;
  VERSION?: string;
  DB: D1Database;
  ENVIRONMENT: string;
  WALLET_HMAC_SECRET: string;
  WALLET_DO: DurableObjectNamespace;
  GAME_TABLES: DurableObjectNamespace;
  LOBBY_COORDINATOR: DurableObjectNamespace;
}

const uuid = z.string().uuid();
const reason = z.string().trim().min(3).max(500);
const duration = z
  .number()
  .int()
  .min(1)
  .max(365 * 86400);
const actions = {
  escalate: z.object({ reason }).strict(),
  mute: z.object({ reason, durationSeconds: duration }).strict(),
  suspend: z.object({ reason, durationSeconds: duration }).strict(),
  ban: z.object({ reason }).strict(),
  unmute: z.object({ reason }).strict(),
  unsuspend: z.object({ reason }).strict(),
  unban: z.object({ reason }).strict(),
  adjust: z
    .object({
      reason,
      idempotencyKey: uuid,
      amount: z
        .number()
        .int()
        .min(-50000)
        .max(50000)
        .refine(n => n !== 0),
    })
    .strict(),
  refund: z.object({ reason, idempotencyKey: uuid, transactionId: uuid }).strict(),
};
const headers = {
  'Cache-Control': 'private, no-store',
};
const ok = (data: unknown) => Response.json({ success: true, data }, { headers });
const fail = (status: number, message: string) =>
  Response.json({ success: false, error: { code: String(status), message } }, { status, headers });
const active = "status='ACTIVE' AND (expires_at IS NULL OR expires_at>?)";

export async function admin(request: Request, env: StaffEnv): Promise<Response> {
  try {
    return await handle(request, env);
  } catch {
    // Never include authorization headers, financial notes or SQL in a response or error log.
    return fail(
      503,
      'Operations temporarily unavailable. Retry wallet operations with the original key.'
    );
  }
}

async function handle(request: Request, env: StaffEnv): Promise<Response> {
  const db = env.DB;
  const session = await staffSession(request, db, env.ENVIRONMENT, env.DATABASE_ENCRYPTION_KEY);
  if (session instanceof Response) return session;
  const { staffId: actor, role } = session;
  const now = Date.now();
  const url = new URL(request.url);
  const path = url.pathname.slice('/api/admin/'.length);
  const get = request.method === 'GET';
  const write = request.method === 'POST';
  const limit = Number(url.searchParams.get('limit') ?? 25);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  const filter = url.searchParams.get('id') ?? '';
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 1000000 ||
    (filter && !uuid.safeParse(filter).success)
  )
    return fail(400, 'Invalid pagination or ID');
  const log = (
    action: string,
    target: string,
    outcome = 'read',
    note = '',
    details = '{}',
    id: string = crypto.randomUUID()
  ) =>
    db
      .prepare(
        'INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome) VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .bind(id, now, actor, role, action, target, note, details, outcome);
  const denied = async (action: string, target: string) => {
    await log(action, target, 'denied').run();
    return fail(403, 'Insufficient permission or protected target');
  };
  if(path==='economy')return role==='admin'?staffEconomy(request,env,actor):denied(path,'');
  if(path==='acquisition')return role==='admin'?campaignAdmin(request,env,log):denied(path,'');
  if(path==='analytics'){
    if(role!=='admin')return denied(path,'');
    if(!get)return fail(405,'Read only');
    const dates=range(url.searchParams,now);
    if(!dates)return fail(400,'Choose up to 31 UTC dates within the last 60 days');
    await log(path,isoDay(dates.from)+'/'+isoDay(dates.to)).run();
    return ok(await analytics(env,dates.from,dates.to,now));
  }
  if(path==='launch-review')return role==='admin'?launchReview(request,env,actor,log):denied(path,'');
  if(path==='launch')return role==='admin'?launchAdmin(request,env,actor,log):denied(path,'');
  const directory = async (kind: string, id = filter) => {
    const ns = env.LOBBY_COORDINATOR;
    const res = await ns.get(ns.idFromName('main-lobby')).fetch('https://internal/staff', {
      method: 'POST',
      body: JSON.stringify({ kind, id, limit, offset }),
    });
    if (!res.ok) throw Error('Directory unavailable');
    return res;
  };
  const table = (id: string) => env.GAME_TABLES.get(env.GAME_TABLES.idFromName(id));
  if(path==='clubs'||path.startsWith('clubs/')){
    if(role==='finance'||(write&&role!=='admin'))return denied('clubs',filter);
    return staffClubs(request,env,actor,path,filter,limit,offset,log);
  }
  if (path === 'announcements' && write) {
    if (role !== 'admin') return denied(path, '');
    const input = broadcastSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return fail(400, 'Invalid announcement');
    const { playerId } = input.data;
    if (playerId && !(await db.prepare('SELECT 1 FROM players WHERE id=?').bind(playerId).first()))
      return fail(404, 'Player not found');
    return broadcast(env, input.data, actor);
  }
  if (path === 'mfa') return mfa(request, db, actor, env.DATABASE_ENCRYPTION_KEY);
  if (/^cases(\/[^/]+)?$/.test(path)) {
    if (!['admin', 'moderator'].includes(role)) return denied('cases', filter);
    return cases(db, request, '', session, false, async (player, event) => {
      await signal(env, player, 'support', event, event.split(':')[0]!).catch(() =>
        console.warn('Support inbox unavailable')
      );
      await notify(env, player, 'support', event).catch(() =>
        console.warn('Case notification unavailable')
      );
    });
  }
  if (get && path === 'me') return ok(session);
  if(path==='operations/control'){
    if(role!=='admin')return denied(path,'');
    if(!write||url.search)return fail(400,'Use POST without filters');
    const payload=await request.json().catch(()=>null);
    if(z.object({action:z.literal('drill')}).strict().safeParse(payload).success)
      return deliveryDrill(env,actor,log);
    return staffControl(env,actor,payload,log);
  }
  if (path === 'operations/live') {
    if (role !== 'admin') return denied(path, '');
    if (!get) return fail(405, 'Read only');
    if (url.search && url.search !== '?daily=1') return fail(400, 'Unsupported health query');
    await log(path, env.VERSION ?? 'test').run();
    const {policy} = await readLaunch(db);
    const [health,safety]=await Promise.all([liveHealth(env,policy,now,url.searchParams.has('daily')),staffStatus(env,actor)]);
    return ok({...health,safety});
  }
  if (write && path === 'operations/rehearsal') {
    if (role !== 'admin') return denied(path, '');
    if (env.ENVIRONMENT !== 'staging') return fail(404, 'Unavailable');
    if (url.search || !z.object({}).strict().safeParse(await request.json().catch(() => null)).success)
      return fail(400, 'No parameters accepted');
    await log(path, '', 'read').run();
    const result = await rehearse(env,(wallet,incident)=>releaseHold(env,actor,incident,'Isolated recovery exercise',log,wallet));
    await log(path, '', 'applied', '', JSON.stringify(result)).run();
    return ok(result);
  }
  if (write && path === 'operations/checkpoint') {
    if (role !== 'admin') return denied(path, '');
    await log(path, '').run();
    await checkpoint(env, now);
    return ok({ checked: true });
  }
  if (path === 'operations' || path === 'operations/policy') {
    if (role !== 'admin') return denied(path, '');
    const current = new Date(now).toISOString().slice(0, 7);
    const month = url.searchParams.get('month') ?? current;
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || month > current)
      return fail(400, 'Invalid month');
    if (get && path === 'operations') {
      await log(path, month).run();
      return ok(await report(env, actor, month));
    }
    if (write && path === 'operations/policy') {
      const input = policySchema.safeParse(await request.json().catch(() => null));
      if (!input.success || input.data.month > current)
        return fail(400, 'Invalid budget, rate or billing month');
      const json = JSON.stringify(input.data);
      await db.batch([
        log(path, input.data.month, 'applied', '', json),
        db
          .prepare('INSERT OR REPLACE INTO ops_policy VALUES(?,?,?)')
          .bind(input.data.month, json, now),
      ]);
      return ok(input.data);
    }
    return fail(405, 'Method not allowed');
  }
  if (get && path === 'players') {
    const q = (url.searchParams.get('q') ?? '').trim();
    if (q.length > 100) return fail(400, 'Search too long');
    const rows = await db
      .prepare(
        `SELECT p.id,p.username,p.created_at createdAt,
      EXISTS(SELECT 1 FROM account_restrictions WHERE player_id=p.id AND type='MUTE' AND ${active}) muted,
      EXISTS(SELECT 1 FROM account_restrictions WHERE player_id=p.id AND type='BAN' AND ${active}) restricted
      FROM players p WHERE p.id=? OR instr(lower(p.username),lower(?))>0
      ORDER BY p.username COLLATE NOCASE,p.id LIMIT ? OFFSET ?`
      )
      .bind(now, now, q, q, limit, offset)
      .all();
    await log('players', '').run();
    return ok(rows.results);
  }
  if (get && (path === 'tables' || path === 'hands')) {
    const res = await directory(path === 'tables' ? 'rooms' : 'hands');
    await log(path, filter).run();
    if (path === 'hands' && role === 'finance') {
      const hands = await res.json<{ actions?: { decisionMs?: number }[] }[]>();
      for (const hand of hands) for (const action of hand.actions ?? []) delete action.decisionMs;
      return ok(hands);
    }
    return ok(await res.json());
  }
  if (get && path === 'integrity/calibration' && ['staging', 'test'].includes(env.ENVIRONMENT)) {
    if (role !== 'admin') return denied(path, '');
    await log(path, '').run();
    return ok(calibration());
  }
  if ((get && path === 'integrity/review') ||
      (write && (path === 'integrity/scan' || path === 'integrity/policy'))) {
    if (!['admin','moderator','auditor'].includes(role) || (write && role !== 'admin')) return denied(path, filter);
    const mode = path.slice('integrity/'.length);
    let change;
    if (mode === 'policy') {
      const parsed = z.object({
        rules: integrityPolicy, revision: z.number().int().nonnegative(), reason,
      }).strict().safeParse(await request.json().catch(() => null));
      if (!parsed.success) return fail(400, 'Invalid integrity thresholds or reason');
      change = parsed.data;
    }
    const auditId = crypto.randomUUID();
    await log(path, filter, write ? 'pending' : 'read', change?.reason ?? '',
      JSON.stringify(change?.rules ?? {}), auditId).run();
    const ns = env.LOBBY_COORDINATOR;
    const response = await ns.get(ns.idFromName('main-lobby')).fetch('https://internal/staff/integrity', {
      method: 'POST', body: JSON.stringify({ mode, id: filter, limit, offset,
        rules: change?.rules, revision: change?.revision }),
    });
    if (write) await db.prepare("UPDATE staff_audit SET outcome=? WHERE id=? AND outcome='pending'")
      .bind(response.ok ? 'applied' : 'rejected', auditId).run();
    if (response.status === 409) return fail(409, 'Thresholds changed. Refresh and retry.');
    if (!response.ok) return fail(503, 'Integrity report unavailable');
    return ok(await response.json());
  }
  if (get && path === 'integrity') {
    if (!['admin', 'moderator', 'auditor'].includes(role)) return denied(path, filter);
    await log(path, filter).run();
    return ok(await (await directory(path)).json());
  }
  if (get && path === 'ledger') {
    if (!['admin', 'finance', 'auditor'].includes(role)) return denied(path, filter);
    await log(path, filter).run();
    const ns = env.WALLET_DO;
    const result = await sendWallet(
      ns.get(ns.idFromName('global-wallet')),
      new Request('https://wallet/wallet/staff', {
        method: 'POST',
        body: JSON.stringify({
          action: 'reviewLedger',
          actor,
          playerId: filter,
          id: crypto.randomUUID(),
        }),
      }),
      env
    );
    if (!result.ok) throw Error('Ledger unavailable');
    const data = (await result.json<{ data: { findings: unknown[]; counts: object } }>()).data;
    return ok({ counts: data.counts, findings: data.findings.slice(offset, offset + limit) });
  }
  if (get && path === 'audit') {
    if (role !== 'admin' && role !== 'auditor') return denied(path, filter);
    const audit = await db
      .prepare(
        `SELECT * FROM staff_audit WHERE (?='' OR target=?)
      ORDER BY created DESC,id LIMIT ? OFFSET ?`
      )
      .bind(filter, filter, limit, offset)
      .all();
    await log('audit', filter).run();
    return ok(audit.results);
  }
  const route = /^(players|tables)\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
  if (!route) return fail(404, 'Unknown staff operation');
  const [, resource, target = '', action = ''] = route;
  if (!uuid.safeParse(target).success) return fail(400, 'Invalid ID');
  if (resource === 'tables') {
    if (!get || action) return fail(404, 'Unknown table operation');
    const response = await table(target).fetch('https://internal/staff/state');
    if (!response.ok) return fail(response.status, 'Table not found');
    await log('table', target).run();
    return ok(await response.json());
  }
  const player = await db
    .prepare('SELECT id,username,created_at createdAt FROM players WHERE id=?')
    .bind(target)
    .first();
  if (!player) return fail(404, 'Player not found');
  if (get && !action) {
    const restrictions = await db
      .prepare(
        `SELECT id,type,reason,applied_at appliedAt,expires_at expiresAt
      FROM account_restrictions WHERE player_id=? AND ${active} ORDER BY applied_at DESC`
      )
      .bind(target, now)
      .all();
    await log('player', target).run();
    const history = await db
      .prepare(
        'SELECT type,reason,status,applied_at appliedAt,expires_at expiresAt FROM account_restrictions WHERE player_id=? ORDER BY applied_at DESC LIMIT 50'
      )
      .bind(target)
      .all();
    const recent =
      (await db
        .prepare(
          "SELECT count(*) n FROM staff_restrictions WHERE player_id=? AND applied_at>=? AND status='ACTIVE'"
        )
        .bind(target, now - 30 * 86400000)
        .first<number>('n')) ?? 0;
    return ok({
      ...player,
      restrictions: restrictions.results,
      history: history.results,
      escalation: escalation(recent),
    });
  }
  const finance = action === 'adjust' || action === 'refund' || action === 'wallet';
  const allowed =
    role === 'admin' ||
    (finance
      ? role === 'finance' || (role === 'auditor' && get)
      : role === 'moderator' && !['ban', 'unban'].includes(action));
  if (!allowed || target === actor) return denied(action, target);
  if(write&&finance&&(await readLaunch(db)).status.financialFreeze){await log(action,target,'denied').run();return fail(503,'Financial operations are suspended')}
  const wallet = async (op: object) => {
    const ns = env.WALLET_DO;
    return sendWallet(
      ns.get(ns.idFromName('global-wallet')),
      new Request('https://wallet/wallet/staff', {
        method: 'POST',
        body: JSON.stringify({ playerId: target, actor, action, ...op }),
      }),
      env
    );
  };
  if (get && action === 'wallet') {
    await log('wallet', target).run();
    const result = await wallet({ id: crypto.randomUUID() });
    if (!result.ok) throw Error('Wallet unavailable');
    return ok((await result.json<{ data: unknown }>()).data);
  }
  if (!write || !Object.hasOwn(actions, action)) return fail(404, 'Unknown player operation');
  const parsed = actions[action as keyof typeof actions].safeParse(
    await request.json().catch(() => null)
  );
  if (!parsed.success)
    return fail(400, 'Invalid operation. Check reason, duration, amount and UUIDs.');
  const body = parsed.data;
  if ('idempotencyKey' in body) {
    const { reason, idempotencyKey: id, ...details } = body;
    const encoded = JSON.stringify(details);
    // Write intent before crossing the object boundary. Reconcile pending
    // operations through the same durable receipt after a timeout.
    await db
      .prepare(
        `INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
      VALUES(?,?,?,?,?,?,?,?,'pending') ON CONFLICT(id) DO NOTHING`
      )
      .bind(id, now, actor, role, action, target, reason, encoded)
      .run();
    const journal = await db
      .prepare(
        `SELECT outcome,result FROM staff_audit WHERE id=? AND actor=? AND
      action=? AND target=? AND reason=? AND details=?`
      )
      .bind(id, actor, action, target, reason, encoded)
      .first<{ outcome: string; result: string }>();
    if (!journal) return fail(409, 'Idempotency key already used');
    if (journal.result) {
      const saved = JSON.parse(journal.result);
      return saved.status === 200 ? ok(saved.data) : fail(saved.status, saved.error);
    }
    const res = await wallet({ id, ...details });
    if (!res.ok && ![400, 404, 409].includes(res.status)) throw Error('Wallet unavailable');
    const result = await res.json<{ data?: unknown; error?: string }>();
    await db
      .prepare("UPDATE staff_audit SET outcome=?,result=? WHERE id=? AND outcome='pending'")
      .bind(res.ok ? 'applied' : 'rejected', JSON.stringify({ status: res.status, ...result }), id)
      .run();
    return res.ok ? ok(result.data) : fail(res.status, result.error ?? 'Wallet operation rejected');
  }

  if (action === 'escalate') {
    const recent =
      (await db
        .prepare(
          "SELECT count(*) n FROM staff_restrictions WHERE player_id=? AND applied_at>=? AND status='ACTIVE'"
        )
        .bind(target, now - 30 * 86400000)
        .first<number>('n')) ?? 0;
    const step = escalation(recent);
    const id = crypto.randomUUID();
    const changes = [
      db
        .prepare(
          `INSERT INTO staff_restrictions(id,player_id,type,reason,applied_by,applied_at,expires_at)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM account_restrictions WHERE player_id=? AND ${active}) AND
      (SELECT count(*) FROM staff_restrictions WHERE player_id=? AND applied_at>=? AND status='ACTIVE')=?`
        )
        .bind(
          id,
          target,
          step.type,
          body.reason,
          actor,
          now,
          now + step.seconds * 1000,
          target,
          now,
          target,
          now - 30 * 86400000,
          recent
        ),
      db
        .prepare(
          `INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
        SELECT ?,?,?,?,'escalate',?,?,?,CASE WHEN EXISTS(SELECT 1 FROM staff_restrictions WHERE id=?) THEN 'applied' ELSE 'rejected' END`
        )
        .bind(id, now, actor, role, target, body.reason, JSON.stringify(step), id),
    ];
    if (step.type === 'BAN')
      changes.push(
        db
          .prepare(
            'DELETE FROM sessions WHERE player_id=? AND EXISTS(SELECT 1 FROM staff_restrictions WHERE id=?)'
          )
          .bind(target, id)
      );
    const result = await db.batch(changes);
    return result[0]?.meta.changes ? ok(step) : fail(409, 'Active restriction or changed history');
  }
  const mute = action === 'mute' || action === 'unmute';
  const permanent = action === 'ban' || action === 'unban';
  const remove = action.startsWith('un');
  const type = mute ? 'MUTE' : 'BAN';
  const expires = 'durationSeconds' in body ? now + Number(body.durationSeconds) * 1000 : null;
  const id = crypto.randomUUID();
  const statements = ['moderation_actions', 'staff_restrictions'].map(source =>
    db
      .prepare(
        `UPDATE ${source} SET status='REVOKED'
    WHERE player_id=? AND type=? AND status='ACTIVE' AND
    (?=1 OR (expires_at IS NULL)=?)`
      )
      .bind(target, type, Number(mute), Number(permanent))
  );
  if (!remove) {
    statements.push(
      db
        .prepare(
          `INSERT INTO staff_restrictions
      (id,player_id,type,reason,applied_by,applied_at,expires_at) VALUES(?,?,?,?,?,?,?)`
        )
        .bind(id, target, type, body.reason, actor, now, expires)
    );
    if (!mute) statements.push(db.prepare('DELETE FROM sessions WHERE player_id=?').bind(target));
  }
  statements.push(log(action, target, 'applied', body.reason, JSON.stringify({ expires }), id));
  await db.batch(statements);
  if (!remove && !mute) {
    // The restriction is already enforced on each socket input. Also close
    // idle tabs promptly without cashing out or disturbing a running hand.
    try {
      const rooms = await (await directory('connections', target)).json<{ room: string }[]>();
      await Promise.allSettled(
        rooms.map(({ room }) =>
          table(room).fetch('https://internal/staff/disconnect', {
            method: 'POST',
            body: JSON.stringify({ playerId: target, expiresAt: expires }),
          })
        )
      );
    } catch {
      /* offline presence is advisory */
    }
  }
  return ok({ id, action, playerId: target, expiresAt: expires });
}

function escalation(recent: number) {
  if (recent === 0) return { type: 'MUTE', seconds: 600 };
  if (recent === 1) return { type: 'MUTE', seconds: 3600 };
  return { type: 'BAN', seconds: recent === 2 ? 86400 : 604800 };
}
