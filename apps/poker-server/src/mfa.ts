import { z } from 'zod';
import { failure, success } from './cases';
import { loginLimit } from './auth-limit';
const enc = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
export const digest = async (s: string) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
function base32(bytes: Uint8Array) {
  let value = 0,
    count = 0,
    out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    count += 8;
    while (count >= 5) {
      count -= 5;
      out += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value >>> count) & 31];
    }
  }
  return out;
}
async function cipher(key: string) {
  return crypto.subtle.importKey(
    'raw',
    await crypto.subtle.digest('SHA-256', enc.encode('primo-staff-mfa:' + key)),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt']
  );
}
async function seal(key: string, staff: string, seed: Uint8Array<ArrayBuffer>) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(staff) },
    await cipher(key),
    seed
  );
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(ciphertext)));
}
// RFC 6238 with the authenticator defaults. Consume a time step in D1,
// including the confirmation step, so a code cannot open two sessions.
export async function checkMfa(
  db: D1Database,
  staff: string,
  key: string,
  code?: string,
  enroll = false
) {
  const record = await db
    .prepare('SELECT secret,started,last_step FROM staff_mfa WHERE staff=?')
    .bind(staff)
    .first<{ secret: string; started: number; last_step: number | null }>();
  if (!record || (record.last_step === null && !enroll)) return enroll ? false : -1;
  if (
    !code ||
    !key ||
    (enroll && (record.last_step !== null || Date.now() - record.started > 600000))
  )
    return false;
  const bytes = Uint8Array.from(atob(record.secret), ch => ch.charCodeAt(0));
  const seed = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(staff) },
    await cipher(key),
    bytes.slice(12)
  );
  const signing = await crypto.subtle.importKey(
    'raw',
    seed,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const now = Math.floor(Date.now() / 30000);
  for (const step of [now, now - 1, now + 1]) {
    const msg = new ArrayBuffer(8);
    new DataView(msg).setUint32(4, step);
    const hash = new DataView(await crypto.subtle.sign('HMAC', signing, msg));
    const digits = String((hash.getUint32(hash.getUint8(19) & 15) & 0x7fffffff) % 1000000).padStart(
      6,
      '0'
    );
    if (digits !== code) continue;
    const consume = db
      .prepare(
        'UPDATE staff_mfa SET last_step=? WHERE staff=? AND secret=? AND ' +
          (enroll ? 'last_step IS NULL' : 'last_step<?')
      )
      .bind(step, staff, record.secret, ...(enroll ? [] : [step]));
    const saved = enroll
      ? (
          await db.batch([
            consume,
            db.prepare('DELETE FROM staff_sessions WHERE staff_id=? AND changes()=1').bind(staff),
          ])
        )[0]
      : await consume.run();
    return saved?.meta.changes ? step : false;
  }
  return false;
}
export async function mfa(req: Request, db: D1Database, staff: string, key: string) {
  if (req.method === 'GET')
    return success({
      enabled: !!(await db
        .prepare('SELECT 1 FROM staff_mfa WHERE staff=? AND last_step IS NOT NULL')
        .bind(staff)
        .first()),
    });
  const limited = await loginLimit(req, db, true);
  if (limited) return limited;
  const input = z
    .object({
      accessKey: z.string().regex(/^ops_[a-f0-9]{64}$/),
      code: z
        .string()
        .regex(/^\d{6}$/)
        .optional(),
    })
    .strict()
    .safeParse(await req.json().catch(() => null));
  if (
    !input.success ||
    !key ||
    !(await db
      .prepare('SELECT 1 FROM staff_accounts WHERE id=? AND key_hash=?')
      .bind(staff, await digest(input.data.accessKey))
      .first())
  )
    return failure(403, 'Check your access key');
  if (!input.data.code) {
    const seed = crypto.getRandomValues(new Uint8Array(20));
    const result = await db
      .prepare(
        `INSERT INTO staff_mfa VALUES(?,?,?,NULL)
    ON CONFLICT(staff) DO UPDATE SET secret=excluded.secret,started=excluded.started WHERE staff_mfa.last_step IS NULL`
      )
      .bind(staff, await seal(key, staff, seed), Date.now())
      .run();
    return result.meta.changes
      ? success({ secret: base32(seed) })
      : failure(409, 'Already enabled');
  }
  if (!(await checkMfa(db, staff, key, input.data.code, true)))
    return failure(403, 'Invalid or expired code');
  return success({ enabled: true });
}
