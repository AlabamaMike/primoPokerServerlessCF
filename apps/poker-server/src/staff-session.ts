import { checkMfa } from './mfa';
import { loginLimit } from './auth-limit';
import { z } from 'zod';

const login = z
  .object({
    username: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_.-]{3,64}$/),
    code: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
    accessKey: z.string().regex(/^ops_[a-f0-9]{64}$/),
  })
  .strict();
const cookieName = '__Host-primo_staff';
const ttl = 1800;
type Identity = { staffId: string; username: string; role: string };
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
// Both tokens and access keys are 256 random bits. Never store the plaintext.
const hash = async (value: string) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));

function reply(status: number, data: unknown, session?: string) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store' });
  if (session !== undefined)
    headers.set(
      'Set-Cookie',
      cookieName +
        '=' +
        session +
        '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' +
        (session ? ttl : 0)
    );
  return Response.json(
    status === 200
      ? { success: true, data }
      : { success: false, error: { code: String(status), message: data } },
    { status, headers }
  );
}

export async function staffSession(
  req: Request,
  db: D1Database,
  environment: string,
  encryptionKey: string
): Promise<Identity | Response> {
  const url = new URL(req.url);
  const expected =
    environment === 'production'
      ? 'https://primo-poker-admin.alabamamike.workers.dev'
      : environment === 'staging'
        ? 'https://primo-poker-admin-staging.alabamamike.workers.dev'
        : environment === 'test' && url.hostname === '127.0.0.1'
          ? url.origin
          : null;
  const origin = req.headers.get('Origin');
  const post = req.method === 'POST';
  if (
    !expected ||
    url.origin !== expected ||
    (origin !== null && origin !== expected) ||
    (post &&
      (origin !== expected ||
        req.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json')) ||
    (!post && req.method !== 'GET') ||
    !url.pathname.startsWith('/api/admin/') ||
    req.headers.has('Upgrade')
  )
    return reply(403, 'Same-origin console required');
  if (req.headers.has('Authorization')) return reply(401, 'Staff session required');
  const cookie = /(?:^|;\s*)__Host-primo_staff=([a-f0-9]{64})(?:;|$)/.exec(
    req.headers.get('Cookie') || ''
  )?.[1];
  const now = Date.now();
  if (post && url.pathname === '/api/admin/login') {
    if (Number(req.headers.get('Content-Length') ?? Infinity) > 2048)
      return reply(413, 'Login too large');
    const limited = await loginLimit(req, db, true, now);
    if (limited) return limited;
    const input = login.safeParse(await req.json().catch(() => null));
    if (!input.success) return reply(401, 'Invalid staff credentials');
    const account = await db
      .prepare(
        `SELECT id staffId,username,role FROM staff_accounts
      WHERE username=? AND key_hash=? AND (expires_at IS NULL OR expires_at>?)`
      )
      .bind(input.data.username, await hash(input.data.accessKey), now)
      .first<Identity>();
    if (!account) return reply(401, 'Invalid staff credentials');
    const step = await checkMfa(db, account.staffId, encryptionKey, input.data.code);
    if (step === false) return reply(401, 'Invalid staff credentials');
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const issued = await db.batch([
      db
        .prepare('DELETE FROM staff_sessions WHERE expires_at<=? OR token_hash=?')
        .bind(now, cookie ? await hash(cookie) : ''),
      db
        .prepare(
          `INSERT INTO staff_sessions(token_hash,staff_id,expires_at)
          SELECT ?,id,? FROM staff_accounts WHERE id=? AND key_hash=?
          AND coalesce((SELECT last_step FROM staff_mfa WHERE staff=staff_accounts.id),-1)=?`
        )
        .bind(
          await hash(token),
          now + ttl * 1000,
          account.staffId,
          await hash(input.data.accessKey),
          step
        ),
    ]);
    if (!issued[1]?.meta.changes) return reply(401, 'Invalid staff credentials');
    return reply(200, account, token);
  }
  if (post && url.pathname === '/api/admin/logout') {
    if (cookie)
      await db
        .prepare('DELETE FROM staff_sessions WHERE token_hash=?')
        .bind(await hash(cookie))
        .run();
    return reply(200, {}, '');
  }
  if (!cookie) return reply(401, 'Staff sign in required');
  const account = await db
    .prepare(
      `SELECT a.id staffId,a.username,a.role FROM staff_sessions s
    JOIN staff_accounts a ON a.id=s.staff_id WHERE s.token_hash=? AND s.expires_at>?
    AND (a.expires_at IS NULL OR a.expires_at>?)`
    )
    .bind(await hash(cookie), now, now)
    .first<Identity>();
  return account ?? reply(401, 'Staff session expired', '');
}
