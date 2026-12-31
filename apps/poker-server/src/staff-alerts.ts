import { EmailMessage } from 'cloudflare:email';
import { z } from 'zod';
import { launchDigest, sendWallet } from '@primo-poker/persistence';
import type { StaffEnv } from './admin';
import { mime, track } from './mail';
import { success, failure } from './cases';
import { type Deliver, scheduleStaff, deliverPending } from './ops-dispatch';

const minute = 60000;
const commands = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('verify'),
      address: z.string().trim().email().max(254).toLowerCase(),
    })
    .strict(),
  z.object({ action: z.literal('confirm'), code: z.string().regex(/^[a-f0-9]{48}$/) }).strict(),
  z.object({ action: z.literal('remove') }).strict(),
  z
    .object({
      action: z.literal('release'),
      incident: z.string().uuid(),
      reason: z.string().trim().min(5).max(300),
    })
    .strict(),
]);
const titles = {
  verify: 'Verify your administrator email',
  incident: 'Operations incident',
  recovery: 'Operations recovery',
  summary: 'Daily operations summary',
};
function provider(env: StaffEnv): Deliver {
  return async (to, kind, message) => {
    if (!env.EMAIL || env.ENVIRONMENT !== 'production') return 'blocked';
    const from = 'security@mail.primopoker.club';
    const title = titles[kind],
      footer =
        kind === 'verify'
          ? 'Enter this code in Live Health within 15 minutes. Never share it.'
          : 'Review Live Health in the separate administrator console.';
    const text = ['PRIMO POKER / STAFF', title, message, footer].join('\n\n');
    const escaped = message
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    const html =
      '<main style="font:16px Arial;color:#103b32"><strong>♠ PRIMO POKER · STAFF</strong><h1>' +
      title +
      '</h1><p style="white-space:pre-wrap;overflow-wrap:anywhere">' +
      escaped +
      '</p><p>' +
      footer +
      '</p></main>';
    let result: 'accepted' | 'retry' | 'blocked' | 'uncertain' = 'accepted';
    try {
      await env.EMAIL.send(
        new EmailMessage(
          from,
          to,
          mime(to, { from, subject: 'Primo Poker | ' + title, html, text })
        )
      );
    } catch (e) {
      const code = (e as { code?: string })?.code;
      result =
        code === 'E_RATE_LIMIT_EXCEEDED'
          ? 'retry'
          : code === 'E_RECIPIENT_SUPPRESSED' || code === 'E_RECIPIENT_NOT_ALLOWED'
            ? 'blocked'
            : 'uncertain';
    }
    await track(
      env.DB,
      'staff',
      result === 'accepted' ? 'accepted' : result === 'blocked' ? 'blocked' : 'failed'
    ).catch(() => console.warn('Staff mail counter unavailable'));
    return result;
  };
}
export async function dispatchStaff(env: StaffEnv) {
  if (env.ENVIRONMENT !== 'production') return;
  const db = env.DB,
    now = Date.now();
  await db.batch([
    db
      .prepare(
        "DELETE FROM ops_contacts WHERE (verified IS NULL AND requested<?) OR staff NOT IN (SELECT id FROM staff_accounts WHERE role='admin' AND (expires_at IS NULL OR expires_at>?))"
      )
      .bind(now - 15 * minute, now),
    db
      .prepare(
        "DELETE FROM ops_dispatch WHERE stamp<? AND (topic='daily' OR EXISTS(SELECT 1 FROM ops_dispatch d WHERE d.staff=ops_dispatch.staff AND d.topic=ops_dispatch.topic AND d.stamp>ops_dispatch.stamp))"
      )
      .bind(now - 31 * 24 * 60 * minute),
  ]);
  if (!(await db.prepare('SELECT 1 FROM ops_contacts WHERE verified IS NOT NULL LIMIT 1').first()))
    return;
  const snapshot = await db
    .prepare('SELECT created,summary,alerts FROM ops_snapshot ORDER BY hour DESC LIMIT 1')
    .first<{ created: number; summary: string; alerts: string }>();
  await scheduleStaff(db, now, snapshot);
  await deliverPending(db, now, provider(env));
}
export async function safetyRequest(
  env: StaffEnv,
  actor: string,
  incident?: string,
  id = String(crypto.randomUUID()),
  wallet?: DurableObjectStub
) {
  const ns = env.WALLET_DO;
  return sendWallet(
    wallet ?? ns.get(ns.idFromName('global-wallet')),
    new Request('https://wallet/wallet/staff', {
      method: 'POST',
      body: JSON.stringify({
        id,
        actor,
        action: incident ? 'release-guard' : 'guard',
        transactionId: incident,
      }),
    }),
    env
  );
}
export async function staffStatus(env: StaffEnv, actor: string) {
  const [guard, contact, last] = await Promise.all([
    safetyRequest(env, actor)
      .then(async r =>
        r.ok
          ? (await r.json<{ data: { incident: string | null; since: number | null } }>()).data
          : null
      )
      .catch(() => null),
    env.DB.prepare('SELECT verified,requested FROM ops_contacts WHERE staff=?')
      .bind(actor)
      .first<{ verified: number | null; requested: number }>(),
    env.DB.prepare(
      'SELECT kind,state,updated FROM ops_dispatch WHERE staff=? ORDER BY stamp DESC LIMIT 5'
    )
      .bind(actor)
      .all(),
  ]);
  return {
    hold: guard ? { incident: guard.incident, since: guard.since } : null,
    contact: contact?.verified
      ? 'verified'
      : contact && contact.requested > Date.now() - 15 * minute
        ? 'pending'
        : 'off',
    deliveries: last.results,
  };
}
type Log = (
  action: string,
  target: string,
  outcome: string,
  note?: string,
  details?: string,
  id?: string
) => D1PreparedStatement;
export async function releaseHold(
  env: StaffEnv,
  actor: string,
  incident: string,
  reason: string,
  log: Log,
  wallet?: DurableObjectStub
) {
  const id = crypto.randomUUID();
  await log(
    wallet ? 'operations/drill-release' : 'operations/release',
    incident,
    'pending',
    reason,
    '{}',
    id
  ).run();
  const r = await safetyRequest(env, actor, incident, id, wallet);
  if (!r.ok && r.status !== 409) throw Error('Wallet unavailable');
  await env.DB.prepare('UPDATE staff_audit SET outcome=? WHERE id=?')
    .bind(r.ok ? 'applied' : 'rejected', id)
    .run();
  return r.ok
    ? success({ released: incident })
    : failure(409, 'Incident changed or wallet still inconsistent', 'SAFETY_HOLD');
}
export async function staffControl(
  env: StaffEnv,
  actor: string,
  raw: unknown,
  log: Log,
  deliver: Deliver = provider(env)
) {
  const parsed = commands.safeParse(raw);
  if (!parsed.success) return failure(400, 'Check the operation and parameters');
  const cmd = parsed.data,
    now = Date.now(),
    db = env.DB;
  if (cmd.action === 'release') return releaseHold(env, actor, cmd.incident, cmd.reason, log);
  const event = 'operations/contact-' + cmd.action;
  if (cmd.action === 'remove') {
    await db.batch([
      db.prepare('DELETE FROM ops_contacts WHERE staff=?').bind(actor),
      log(event, '', 'applied'),
    ]);
    return success({ removed: true });
  }
  if (cmd.action === 'confirm') {
    const [update] = await db.batch([
      db
        .prepare(
          'UPDATE ops_contacts SET verified=?,digest=NULL WHERE staff=? AND digest=? AND requested>? AND verified IS NULL'
        )
        .bind(now, actor, await launchDigest(cmd.code), now - 15 * minute),
      log(event, '', 'read'),
    ]);
    if (!update?.meta.changes) return failure(409, 'Invalid or expired verification code');
    return success({ verified: true });
  }
  const code = Array.from(crypto.getRandomValues(new Uint8Array(24)), v =>
    v.toString(16).padStart(2, '0')
  ).join('');
  const hash = await launchDigest(code);
  const [saved] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO ops_contacts(staff,address,digest,requested)
   SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM players WHERE email=? COLLATE NOCASE)
   AND NOT EXISTS(SELECT 1 FROM staff_audit WHERE actor=? AND action='operations/contact-verify' AND created>?)
   ON CONFLICT(staff) DO UPDATE SET digest=excluded.digest,address=excluded.address,requested=excluded.requested
   WHERE verified IS NULL AND NOT EXISTS(SELECT 1 FROM ops_contacts WHERE address=excluded.address AND staff!=excluded.staff)`
      )
      .bind(actor, cmd.address, hash, now, cmd.address, actor, now - minute),
    log(event, '', 'read'),
  ]);
  if (!saved?.meta.changes)
    return failure(409, 'Use a separate staff mailbox and wait a minute before retrying');
  if ((await deliver(cmd.address, 'verify', code)) !== 'accepted') {
    await db.prepare('DELETE FROM ops_contacts WHERE staff=? AND digest=?').bind(actor, hash).run();
    return failure(503, 'Verification could not be sent');
  }
  return success({ pending: true });
}

// Only the ephemeral release-test administrator can exercise this sink.
// It has no provider binding, accepts no address and never returns a code.
export async function deliveryDrill(env: StaffEnv, actor: string, log: Log) {
  const db = env.DB;
  const now = Date.now();
  if (
    !['test', 'staging'].includes(env.ENVIRONMENT) ||
    !(await db
      .prepare(
        'SELECT 1 FROM staff_accounts WHERE id=? AND expires_at BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM ops_contacts WHERE staff=?)'
      )
      .bind(actor, now, now + 15 * minute, actor)
      .first())
  )
    return failure(404, 'Unavailable');
  const address = crypto.randomUUID() + '@example.invalid';
  let code = '',
    attempts = 0;
  const received: string[] = [];
  const sink: Deliver = async (to, kind, message) => {
    if (to !== address) throw Error('Wrong target');
    if (kind === 'verify') code = message;
    else if (kind === 'summary' && ++attempts === 1) return 'retry';
    else received.push(kind);
    return 'accepted';
  };
  const control = (cmd: unknown) => staffControl(env, actor, cmd, log, sink);
  const tick = async (offset: number, alerts: string[]) => {
    const at = Math.floor(now / 86400000) * 86400000 + (offset - 15) * minute;
    await scheduleStaff(
      db,
      at,
      { created: at, summary: '{}', alerts: JSON.stringify(alerts) },
      actor
    );
    await deliverPending(db, at, sink, actor);
  };
  try {
    if (!(await control({ action: 'verify', address })).ok) throw Error('No verification');
    await tick(0, []);
    if (
      received.length ||
      attempts ||
      !code ||
      (await control({ action: 'confirm', code: '0'.repeat(48) })).ok
    )
      throw Error('Unverified delivery');
    if (
      !(await control({ action: 'confirm', code })).ok ||
      (await control({ action: 'confirm', code })).ok
    )
      throw Error('Verification replay');
    const issue = ['Wallet reconciliation mismatch'];
    await Promise.all([tick(0, issue), tick(0, issue)]);
    await tick(1, issue);
    await tick(11, []);
    await tick(12, []);
    if (received.sort().join(',') !== 'incident,recovery,summary' || Number(attempts) !== 2)
      throw Error('Unexpected mail totals');
    return success({ incident: 1, recovery: 1, summary: 1, retries: 1 });
  } finally {
    await db
      .prepare('DELETE FROM ops_contacts WHERE staff=? AND address=?')
      .bind(actor, address)
      .run();
  }
}
