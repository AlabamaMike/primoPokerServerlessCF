import { z } from 'zod';
import { readLaunch } from '@primo-poker/persistence';
import type { StaffEnv } from './admin';
import { admissionStatus } from './ops-health';
import { report } from './operations';
import { success, failure } from './cases';
import { checks, verdict, type Evidence } from './launch-checks';

const input = z
  .object({
    previous: z.string().uuid().nullable(),
    version: z.string(),
    policyRevision: z.number().int().nonnegative(),
    proof: z.string().uuid().nullable(),
    decision: z.enum(['hold', 'ready']),
    reason: z.string().trim().min(3).max(300),
    warnings: z.array(z.string()).max(100),
    checklist: z
      .object({
        frontend: z.boolean(),
        compliance: z.boolean(),
        support: z.boolean(),
        rollback: z.boolean(),
        alerts: z.boolean(),
      })
      .strict(),
  })
  .strict();
type Entry = Evidence & {
  id: string;
  created: number;
  decision: string;
  reason: string;
  checklist: string;
  evidence: string;
};

export async function launchReview(
  req: Request,
  env: StaffEnv,
  actor: string,
  log: (action: string, target: string) => D1PreparedStatement
) {
  if (!['GET', 'POST'].includes(req.method)) return failure(405, 'Unsupported method');
  const change = req.method === 'POST' ? input.safeParse(await req.json().catch(() => null)) : null;
  if (change && !change.success) return failure(400, 'Check the review, checklist and reason.');
  const db = env.DB,
    now = Date.now(),
    version = env.VERSION ?? 'test';
  const [{ policy, status }, ops, facts, proof, rows] = await Promise.all([
    readLaunch(db),
    report(env, actor, new Date(now).toISOString().slice(0, 7), now, true),
    db
      .prepare(
        `SELECT COUNT(*) administrators, COUNT(m.last_step) enrolled,
      (SELECT max(created) FROM ops_snapshot) snapshot,
      (SELECT count(*) FROM players WHERE created_at>=date('now')) registered,
      (SELECT COUNT(DISTINCT player) FROM launch_seats) concurrent,
      (SELECT COUNT(*) FROM case_events e WHERE state<>'resolved' AND revision=
        (SELECT max(revision) FROM case_events WHERE ticket=e.ticket)) cases
      FROM staff_accounts a LEFT JOIN staff_mfa m ON m.staff=a.id
      WHERE role='admin' AND (a.expires_at IS NULL OR a.expires_at>?)`
      )
      .bind(now)
      .first<{
        administrators: number;
        enrolled: number;
        snapshot: number | null;
        registered: number;
        concurrent: number;
        cases: number;
      }>(),
    db
      .prepare(
        'SELECT id,version,verified,run,evidence FROM launch_proofs ORDER BY seq DESC LIMIT 1'
      )
      .first<{ id: string; version: string; verified: number; run: string; evidence: string }>(),
    db
      .prepare(
        'SELECT id,created,decision,reason,version,policyRevision,proof,checklist,evidence FROM launch_reviews ORDER BY seq DESC LIMIT 10'
      )
      .all<Entry>(),
  ]);
  if (!facts) return failure(503, 'Launch checks unavailable.');
  const signals = {
    ...facts,
    ...ops.readiness,
    alerts: [...ops.alerts, ...admissionStatus(policy, facts.registered, facts.concurrent).warnings],
    releaseVerified: proof?.version === version && proof.verified <= now,
  };
  const evidence = {
    version,
    policyRevision: status.revision,
    proof: proof?.id ?? null,
    ...checks(now, policy, signals),
  };
  const history = rows.results.map(({ checklist, evidence: stored, ...entry }) => ({
    ...entry,
    checklist: JSON.parse(checklist),
    ...JSON.parse(stored),
  }));
  const previous = history[0]?.id ?? null;
  if (!change) {
    await log('launch/review', version).run();
    return success({
      environment: env.ENVIRONMENT,
      checkedAt: now,
      ...evidence,
      previous,
      signals,
      history,
      status: verdict(now, evidence, history[0]),
      registration: policy.registration,
      limits: { daily: policy.registrationsPerDay, concurrent: policy.concurrentPlayers },
      release: proof && { ...proof, evidence: JSON.parse(proof.evidence) },
    });
  }
  const d = change.data;
  const stale = () =>
    failure(409, 'Review evidence changed. Refresh before recording.', 'REVIEW_CHANGED');
  if (
    d.previous !== previous ||
    d.version !== version ||
    d.policyRevision !== status.revision ||
    d.proof !== evidence.proof
  )
    return stale();
  if (d.decision === 'ready') {
    if (evidence.blockers.length || !Object.values(d.checklist).every(Boolean))
      return failure(409, 'Clear all blockers and complete the checklist.', 'LAUNCH_BLOCKED');
    if (evidence.warnings.some(w => !d.warnings.includes(w))) return stale();
  }
  const id = crypto.randomUUID();
  const [saved] = await db.batch([
    db
      .prepare(
        `INSERT INTO launch_reviews(id,created,actor,decision,reason,version,policyRevision,proof,checklist,evidence)
      SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT id FROM launch_reviews ORDER BY seq DESC LIMIT 1) IS ?
        AND (SELECT COALESCE(MAX(revision),0) FROM launch_revisions)=?
        AND (SELECT id FROM launch_proofs ORDER BY seq DESC LIMIT 1) IS ?`
      )
      .bind(
        id,
        now,
        actor,
        d.decision,
        d.reason,
        version,
        d.policyRevision,
        d.proof,
        JSON.stringify(d.checklist),
        JSON.stringify({ signals, ...evidence }),
        previous,
        d.policyRevision,
        d.proof
      ),
    db
      .prepare(
        `INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
      SELECT ?,?,?,'admin','launch/decision',?,?,?,'applied' WHERE changes()=1`
      )
      .bind(
        crypto.randomUUID(),
        now,
        actor,
        id,
        d.reason,
        JSON.stringify({ version, decision: d.decision, revision: d.policyRevision })
      ),
  ]);
  return saved!.meta.changes ? success({ id, decision: d.decision }) : stale();
}
