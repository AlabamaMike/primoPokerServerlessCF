import type { LaunchPolicy } from '@primo-poker/persistence';

const hour = 3600000;
export interface Evidence {
  version: string;
  policyRevision: number;
  proof: string | null;
  blockers: string[];
  warnings: string[];
}
export type LastReview = Evidence & { decision: string; created: number };
export function verdict(now: number, current: Evidence, last?: LastReview) {
  if (current.blockers.length) return 'blocked';
  if (!last) return 'pending';
  if (last.decision === 'hold') return 'hold';
  if (
    last.version !== current.version ||
    last.policyRevision !== current.policyRevision ||
    last.proof !== current.proof ||
    last.created > now ||
    now - last.created >= 24 * hour ||
    current.warnings.some(w => !last.warnings.includes(w))
  )
    return 'expired';
  return 'ready';
}

export function checks(
  now: number,
  policy: LaunchPolicy,
  signals: {
    wallet: boolean;
    games: boolean;
    backups: boolean;
    administrators: number;
    enrolled: number;
    snapshot: number | null;
    releaseVerified: boolean;
    registered: number;
    concurrent: number;
    cases: number;
    alerts: string[];
  }
) {
  const blockers: string[] = [];
  const warnings = new Set(signals.alerts);
  if (!signals.releaseVerified)
    blockers.push('No staging verification for this build. Check the release job.');
  if (!signals.administrators || signals.enrolled !== signals.administrators)
    blockers.push('Every active administrator must enroll an authenticator in Security.');
  if (!signals.wallet) blockers.push('Review wallet reconciliation and pending operations.');
  if (!signals.games) blockers.push('Check the table directory and stalled games.');
  if (!signals.backups) blockers.push('Verify D1 recovery and object checkpoints within 36 hours.');
  if (!signals.snapshot || signals.snapshot > now || now - signals.snapshot > 1.5 * hour)
    blockers.push('Check the hourly Operations snapshot. It must be less than 90 minutes old.');
  if (policy.registration !== 'open') blockers.push('Registration is restricted.');
  if (policy.financialFreeze) blockers.push('Financial freeze is active.');
  if (policy.maintenance && policy.maintenance.end > now) {
    if (policy.maintenance.start <= now) blockers.push('Maintenance is active.');
    else warnings.add('Review scheduled maintenance.');
  }
  if (policy.registrationsPerDay !== null && signals.registered >= policy.registrationsPerDay)
    blockers.push('Daily registration limit reached.');
  if (policy.concurrentPlayers !== null && signals.concurrent >= policy.concurrentPlayers)
    blockers.push('Concurrent player limit reached.');
  for (const [name, enabled] of Object.entries(policy.features))
    if (!enabled) warnings.add('Restricted feature — ' + name);
  if (signals.cases) warnings.add('Review unresolved support cases.');
  return { blockers, warnings: [...warnings].sort() };
}
