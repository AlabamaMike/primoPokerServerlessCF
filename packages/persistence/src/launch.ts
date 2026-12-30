export const features = ['tournaments', 'transfers', 'deposits', 'chat', 'newTables'] as const;
export type LaunchFeature = (typeof features)[number];
export interface LaunchPolicy {
  registration: 'open' | 'invite' | 'closed';
  registrationsPerDay: number | null;
  concurrentPlayers: number | null;
  financialFreeze: boolean;
  // A disabled feature can still be released to named invitation cohorts.
  features: Record<LaunchFeature, boolean>;
  cohorts: Record<string, LaunchFeature[]>;
  maintenance: { start: number; end: number; message: string } | null;
}
export const initialLaunch: LaunchPolicy = {
  registration: 'open',
  registrationsPerDay: null,
  concurrentPlayers: null,
  financialFreeze: false,
  features: { tournaments: true, transfers: true, deposits: true, chat: true, newTables: true },
  cohorts: {},
  maintenance: null,
};
export async function launchDigest(code: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
export function launchStatus(
  policy: LaunchPolicy,
  revision: number,
  cohort?: string,
  now = Date.now()
) {
  const { registration, financialFreeze, maintenance: m } = policy;
  const maintenance =
    m && m.end > now
      ? {
          ...m,
          active: m.start <= now,
          secondsUntilStart: Math.max(0, Math.ceil((m.start - now) / 1000)),
          secondsUntilEnd: Math.ceil((m.end - now) / 1000),
        }
      : null;
  const enabled = { ...policy.features };
  if (cohort && Object.hasOwn(policy.cohorts, cohort))
    for (const f of policy.cohorts[cohort]!) enabled[f] = true;
  return {
    revision,
    serverTime: now,
    registration,
    financialFreeze,
    maintenance,
    features: enabled,
  };
}
export async function readLaunch(db?: D1Database, player?: string) {
  const row =
    db &&
    (await db
      .prepare(
        `SELECT r.policy,r.revision,
    (SELECT cohort FROM launch_invites i JOIN launch_redemptions u ON u.invite=i.id WHERE player=?) cohort
    FROM launch_revisions r ORDER BY revision DESC LIMIT 1`
      )
      .bind(player ?? null)
      .first<{ policy: string; revision: number; cohort: string }>());
  const policy: LaunchPolicy = row ? JSON.parse(row.policy) : initialLaunch;
  return { policy, status: launchStatus(policy, row?.revision ?? 0, row?.cohort) };
}
export type LaunchStatus = ReturnType<typeof launchStatus>;
export function launchError(status: LaunchStatus, feature?: LaunchFeature, financial = false) {
  if (status.maintenance?.active)
    return { code: 'MAINTENANCE', message: status.maintenance.message, status: 503 };
  if (financial && status.financialFreeze)
    return { code: 'FINANCIAL_FREEZE', message: 'Financial operations are suspended', status: 503 };
  if (feature && !status.features[feature])
    return { code: 'FEATURE_DISABLED', message: feature + ' is disabled', status: 403 };
  return undefined;
}

// The table persists a pending hold before admission. Replaying a hold is safe
// even if the cap has since changed. A second table uses the same player slot.
export async function admitSeat(db: D1Database, hold: string, player: string, room: string) {
  const result = await db
    .prepare(
      `WITH capacity AS
    (SELECT json_extract(policy,'$.concurrentPlayers') cap FROM launch_revisions ORDER BY revision DESC LIMIT 1)
    INSERT INTO launch_seats(hold,player,room)
    SELECT ?,?,? WHERE (SELECT cap FROM capacity) IS NULL OR
      EXISTS(SELECT 1 FROM launch_seats WHERE player=?) OR
      (SELECT COUNT(DISTINCT player) FROM launch_seats)<(SELECT cap FROM capacity)
    ON CONFLICT(hold) DO UPDATE SET player=excluded.player`
    )
    .bind(hold, player, room, player)
    .run();
  return !!result.meta.changes;
}
