import { z } from 'zod';
import {
  features,
  initialLaunch,
  launchDigest,
  readLaunch,
  type LaunchPolicy,
} from '@primo-poker/persistence';
import type { StaffEnv } from './admin';

const limit = z.number().int().min(1).max(1000000).nullable();
const cohort = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const stamp = z.number().int().safe().positive();
const policySchema = z
  .object({
    registration: z.enum(['open', 'invite', 'closed']),
    registrationsPerDay: limit,
    concurrentPlayers: limit,
    financialFreeze: z.boolean(),
    features: z
      .object({
        tournaments: z.boolean(),
        newTables: z.boolean(),
        transfers: z.boolean(),
        deposits: z.boolean(),
        chat: z.boolean(),
      })
      .strict(),
    cohorts: z
      .record(cohort, z.array(z.enum(features)).max(features.length))
      .refine(c => Object.keys(c).length <= 20),
    maintenance: z
      .object({ start: stamp, end: stamp, message: z.string().trim().min(1).max(240) })
      .strict()
      .refine(m => m.end > m.start && m.end - m.start <= 7 * 86400000 && m.end < 8640000000000000)
      .nullable(),
  })
  .strict();
const reason = z.string().trim().min(3).max(300);
const revision = z.number().int().nonnegative();
const mutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('publish'), policy: policySchema, reason, revision }).strict(),
  z.object({ action: z.literal('rollback'), target: revision, reason, revision }).strict(),
  z
    .object({
      action: z.literal('invite'),
      cohort,
      maxUses: z.number().int().min(1).max(10000),
      expires: stamp,
      reason,
    })
    .strict(),
  z.object({ action: z.literal('revoke'), id: z.string().uuid(), reason }).strict(),
]);
const ok = (data: unknown) => Response.json({ success: true, data });
const fail = (status: number, message: string) =>
  Response.json({ success: false, error: { code: String(status), message } }, { status });
export async function launchAdmin(
  request: Request,
  env: StaffEnv,
  actor: string,
  log: (
    action: string,
    target: string,
    outcome?: string,
    note?: string,
    details?: string
  ) => D1PreparedStatement
) {
  const db = env.DB,
    now = Date.now();
  const { policy, status } = await readLaunch(db);
  if (request.method === 'GET') {
    const url = new URL(request.url),
      invite = url.searchParams.get('invite');
    if (invite) {
      if (!z.string().uuid().safeParse(invite).success) return fail(400, 'Invalid invitation ID');
      await log('launch/redemptions', invite).run();
      return ok(
        (
          await db
            .prepare(
              `SELECT r.player,p.username,r.redeemed FROM launch_redemptions r
        JOIN players p ON p.id=r.player WHERE invite=? ORDER BY redeemed DESC LIMIT 100`
            )
            .bind(invite)
            .all()
        ).results
      );
    }
    const counts = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM players WHERE created_at>=date('now')) registeredToday,
      COUNT(DISTINCT player) concurrentPlayers, COUNT(*) fundedSeats FROM launch_seats`
      )
      .first();
    if (url.searchParams.get('counts') === '1')
      return ok({ ...counts, revision: status.revision, now });
    const [history, invites] = await db.batch([
      db.prepare(
        'SELECT revision,created,actor,reason,policy FROM launch_revisions ORDER BY revision DESC LIMIT 30'
      ),
      db
        .prepare(
          `SELECT id,cohort,expires,created,revoked,max_uses maxUses,
        (SELECT COUNT(*) FROM launch_redemptions WHERE invite=i.id) uses FROM launch_invites i
        ORDER BY (revoked IS NULL AND expires>?) DESC,created DESC LIMIT 100`
        )
        .bind(now),
      log('launch', ''),
    ]);
    return ok({ policy, status, counts, history: history!.results, invites: invites!.results });
  }
  if (request.method !== 'POST') return fail(405, 'Unsupported method');
  const input = mutation.safeParse(await request.json().catch(() => null));
  if (!input.success) return fail(400, 'Check policy, limits, schedule and reason');
  const change = input.data;
  if (change.action === 'invite') {
    if (change.expires <= now || change.expires > now + 365 * 86400000)
      return fail(400, 'Use a future expiration within one year');
    const id = crypto.randomUUID(),
      code = crypto.randomUUID().replaceAll('-', '');
    await db.batch([
      db
        .prepare('INSERT INTO launch_invites VALUES(?,?,?,?,?,?,NULL)')
        .bind(id, await launchDigest(code), change.cohort, change.maxUses, change.expires, now),
      log(
        'launch/invite',
        id,
        'applied',
        change.reason,
        JSON.stringify({ cohort: change.cohort, maxUses: change.maxUses, expires: change.expires })
      ),
    ]);
    return ok({ id, code });
  }
  if (change.action === 'revoke') {
    const [result] = await db.batch([
      db
        .prepare('UPDATE launch_invites SET revoked=? WHERE id=? AND revoked IS NULL')
        .bind(now, change.id),
      db
        .prepare(
          `INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
        SELECT ?,?,?,'admin','launch/revoke',?,?,'{}','applied' WHERE changes()=1`
        )
        .bind(crypto.randomUUID(), now, actor, change.id, change.reason),
    ]);
    return result!.meta.changes ? ok({ revoked: true }) : fail(404, 'No active invitation found');
  }
  const stale = () => fail(409, 'Launch policy changed. Reload before saving.');
  if (change.revision !== status.revision) return stale();
  let next: LaunchPolicy;
  if (change.action === 'publish') next = change.policy;
  else if (!change.target) next = initialLaunch;
  else {
    const previous = await db
      .prepare('SELECT policy FROM launch_revisions WHERE revision=?')
      .bind(change.target)
      .first<string>('policy');
    if (!previous) return fail(404, 'Revision unavailable');
    next = policySchema.parse(JSON.parse(previous));
  }
  const version = status.revision + 1;
  const [written] = await db.batch([
    db
      .prepare(
        `INSERT INTO launch_revisions
    SELECT ?,?,?,?,? WHERE (SELECT COALESCE(MAX(revision),0) FROM launch_revisions)=?`
      )
      .bind(version, JSON.stringify(next), actor, change.reason, now, status.revision),
    db
      .prepare(
        `INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
      SELECT ?,?,?,'admin',?,?,?,?,'applied' WHERE changes()=1`
      )
      .bind(
        crypto.randomUUID(),
        now,
        actor,
        'launch/' + change.action,
        String(version),
        change.reason,
        JSON.stringify({
          from: status.revision,
          source: change.action === 'rollback' ? change.target : null,
        })
      ),
  ]);
  if (!written!.meta.changes) return stale();
  const ns = env.LOBBY_COORDINATOR;
  const notified = await ns
    .get(ns.idFromName('main-lobby'))
    .fetch('https://internal/launch', { method: 'POST' })
    .then(r => r.ok)
    .catch(() => false);
  return ok({ revision: version, notified });
}
