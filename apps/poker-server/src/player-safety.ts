import {playerEconomy} from "./economy";
import {community} from './community';
import {referrals, type PromotionEnv} from './acquisition';
import {rankingRoute} from './rankings';
import {engagementRoute} from './engagement';
import {matchRoute} from './match-api';
import { disconnectSessions } from '@primo-poker/persistence';
import { clubRoute } from './clubs';
import { lobby, signal, inboxRoute, type InboxEnv } from './inbox';
import { type MailEnv, send, notify } from './mail';
import { AuthenticationManager, PasswordManager, PasswordSchema } from '@primo-poker/security';
import { z } from 'zod';
import { cases, success, failure } from './cases';
import { digest } from './mfa';
import { loginLimit } from './auth-limit';
type Env = MailEnv & InboxEnv & PromotionEnv & { VERSION?:string; JWT_SECRET: string; GAME_TABLES: DurableObjectNamespace };
const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(24)), v => v.toString(16).padStart(2, '0')).join(
    ''
  );
const code = z.string().regex(/^[a-f0-9]{48}$/);
const credentials = z.object({
  username: z.string().min(1).max(255),
  password: z.string().min(1).max(1000),
});
const invalid = (field: string) => failure(400, 'Invalid ' + field, 'INVALID_INPUT', field);
const denied = () => failure(401, 'Authentication required');
type Account = { id: string; email: string; password_hash: string; password_salt: string };
async function authenticate(db: D1Database, input: unknown, id?: string) {
  const parsed = credentials.safeParse(input);
  if (!parsed.success) return null;
  const account = await db
    .prepare(
      'SELECT id,email,password_hash,password_salt FROM players WHERE ' +
        (id ? 'id=?' : 'username=?1 OR email=?1')
    )
    .bind(id ?? parsed.data.username)
    .first<Account>();
  const valid = await PasswordManager.verifyPassword(
    parsed.data.password,
    account?.password_hash ?? '0'.repeat(64),
    account?.password_salt ?? '0'.repeat(32)
  );
  return valid ? account : null;
}
export async function deliver(
  env: Env,
  player: string,
  email: string,
  purpose: 'verify' | 'reset'
) {
  if (!env.EMAIL) return false;
  const token = random();
  const inserted = await env.DB.prepare(
    `INSERT INTO security_codes VALUES(?,?,?,?,?)
    ON CONFLICT(player,purpose) DO UPDATE SET email=excluded.email,digest=excluded.digest,expires=excluded.expires
    WHERE security_codes.expires<=?`
  )
    .bind(player, purpose, email, await digest(token), Date.now() + 900000, Date.now() + 840000)
    .run();
  if (!inserted.meta.changes) return true;
  const accepted = await send(env, email, purpose, token);
  if (!accepted)
    await env.DB.prepare('DELETE FROM security_codes WHERE player=? AND digest=?')
      .bind(player, await digest(token))
      .run();
  return accepted;
}
async function reset(env: Env, ctx: ExecutionContext, input: unknown) {
  const db = env.DB;
  const parsed = z.object({ code, password: PasswordSchema }).strict().safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    if (issue.path[0] === 'password')
      return failure(400, issue.message, 'PASSWORD_POLICY', 'password');
    if (issue.path[0] === 'code')
      return failure(
        400,
        'Expected 48 lowercase hexadecimal characters',
        'INVALID_CODE_FORMAT',
        'code'
      );
    return failure(400, 'Invalid reset fields', 'INVALID_INPUT');
  }
  const key = await digest(parsed.data.code);
  const { hash, salt } = await PasswordManager.hashPassword(parsed.data.password);
  // The freshly salted hash identifies the successful writer within this
  // transaction. A stale or reused code cannot revoke someone else's sessions.
  const affected = '(SELECT id FROM players WHERE password_hash=? AND password_salt=?)';
  const result = await db.batch([
    db
      .prepare(
        `UPDATE players SET password_hash=?,password_salt=?,updated_at=datetime('now') WHERE id IN (
    SELECT player FROM player_security WHERE recovery_hash=? UNION ALL
    SELECT c.player FROM security_codes c JOIN player_security s ON c.player=s.player JOIN players p ON c.player=p.id
    WHERE c.digest=? AND c.purpose='reset' AND c.expires>? AND c.email=s.verified_email AND c.email=p.email) RETURNING id`
      )
      .bind(hash, salt, key, key, Date.now()),
    db.prepare('DELETE FROM sessions WHERE player_id IN ' + affected + ' RETURNING id').bind(hash, salt),
    db.prepare('DELETE FROM security_codes WHERE player IN ' + affected).bind(hash, salt),
    db
      .prepare('UPDATE player_security SET recovery_hash=NULL WHERE player IN ' + affected)
      .bind(hash, salt),
  ]);
  const player = (result[0]?.results[0] as { id?: string } | undefined)?.id;
  if (typeof player !== 'string')
    return failure(400, 'Invalid or expired code', 'INVALID_OR_EXPIRED_CODE', 'code');
  await disconnectSessions(env.LOBBY_COORDINATOR, player,
    (result[1]!.results as {id:string}[]).map(row => row.id));
  ctx.waitUntil(
    signal(env, player, 'security', crypto.randomUUID(), null).catch(() =>
      console.warn('Security inbox unavailable')
    )
  );
  ctx.waitUntil(
    notify(env, player, 'security').catch(() => console.warn('Security notification unavailable'))
  );
  return success({ reset: true });
}
export async function playerSafety(req: Request, env: Env, ctx: ExecutionContext) {
  const db = env.DB,
    path = new URL(req.url).pathname.slice(5),
    post = req.method === 'POST';
  if (req.method === 'OPTIONS')
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      },
    });
  if (!post && req.method !== 'GET') return failure(405, 'Method not allowed');
  if (post && Number(req.headers.get('Content-Length') ?? Infinity) > 16384)
    return failure(413, 'Request too large', 'PAYLOAD_TOO_LARGE');
  const read = () => req.json().catch(() => null);
  if (
    post &&
    [
      'account/reset',
      'account/forgot',
      'account/appeal',
      'account/recovery-key',
      'account/verify',
    ].includes(path)
  ) {
    const limited = await loginLimit(req, db, false);
    if (limited) return limited;
  }
  if (post && path === 'account/reset') return reset(env, ctx, await read());
  if (post && path === 'account/forgot') {
    const parsed = z
      .object({ email: z.string().email().max(254) })
      .strict()
      .safeParse(await read());
    if (!parsed.success) return invalid('email');
    if (!env.EMAIL) return failure(503, 'Email delivery unavailable. Use a saved recovery key.');
    ctx.waitUntil(
      (async () => {
        const player = await db
          .prepare(
            'SELECT id FROM players JOIN player_security ON player=id WHERE email=? AND verified_email=email'
          )
          .bind(parsed.data.email)
          .first<string>('id');
        if (player) await deliver(env, player, parsed.data.email, 'reset');
      })().catch(() => console.warn('Account email unavailable'))
    );
    return success({ accepted: true });
  }
  // Restricted users can file an appeal with password proof. No session is minted.
  if (post && path === 'account/appeal') {
    const data = (await read()) as {
      subject?: string;
      message?: string;
      id?: string;
      revision?: number;
    };
    const account = await authenticate(db, data);
    if (!account) return denied();
    if (data.id !== undefined) {
      if (!z.string().uuid().safeParse(data.id).success) return invalid('id');
      const url = new URL('/api/cases/' + data.id, req.url);
      const options =
        data.message === undefined
          ? {}
          : {
              method: 'POST',
              body: JSON.stringify({
                action: 'reply',
                revision: data.revision,
                message: data.message,
              }),
            };
      return cases(db, new Request(url, options), account.id, undefined, true);
    }
    return cases(
      db,
      new Request(new URL('/api/cases', req.url), {
        method: 'POST',
        body: JSON.stringify({ kind: 'appeal', subject: data.subject, message: data.message }),
      }),
      account.id,
      undefined,
      true
    );
  }
  const token = /^Bearer (\S+)$/i.exec(req.headers.get('Authorization') ?? '')?.[1];
  if (!token) return denied();
  const { valid, payload } = await new AuthenticationManager(env.JWT_SECRET, db).verifyAccessToken(
    token
  );
  if (!valid || !payload) return denied();
  const id = payload.userId;
  if(path==='economy'||path.startsWith('economy/'))return playerEconomy(req,env,id,path);
  if(path==='community'||path.startsWith('community/'))return community(req,env,id,path,ctx);
  if(path==='referrals'||path.startsWith('referrals/'))return referrals(req,env,id,path);
  if(path==='rankings'||path.startsWith('rankings/'))return rankingRoute(req,env,id,path);
  if(path==='engagement'||path.startsWith('engagement/'))return engagementRoute(req,env,id,path,ctx);
  if(path==='matchmaking'||path.startsWith('matchmaking/'))return matchRoute(req,env,id,path);
  if(path==='feedback')return post?cases(db,req,id,undefined,false,undefined,env.VERSION??'local'):failure(405,'Method not allowed');
  if(path==='clubs'||path.startsWith('clubs/'))return clubRoute(req,env,id,ctx);
  if (/^notifications(\/|$)/.test(path)) return inboxRoute(req, env, id, ctx);
  if (path === 'cases/hand-dispute') {
    if (!post) return failure(405, 'Method not allowed');
    const input = z.object({
      gameId: z.string().uuid(),
      commitment: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      message: z.string().trim().min(3).max(1200),
    }).strict().safeParse(await read());
    if (!input.success)
      return failure(400, 'Invalid hand dispute', 'INVALID_DISPUTE', String(input.error.issues[0]?.path[0] ?? 'body'));
    const {gameId, commitment, message} = input.data;
    const result = await lobby(env).fetch('https://internal/replay', {
      method: 'POST', body: JSON.stringify({game:gameId, player:id}),
    });
    if (result.status === 429) return result;
    if (result.status === 404) return failure(404, 'Hand not found', 'HAND_NOT_FOUND');
    if (!result.ok) return failure(503, 'Hand history unavailable');
    const {hand} = await result.json<{hand:{dealCommitment?:string}}>();
    const comparison = !commitment || !hand.dealCommitment ? 'comparison unavailable'
      : commitment === hand.dealCommitment ? 'matching commitment' : 'reported mismatch';
    return cases(db, new Request(new URL('/api/cases', req.url), {
      method: 'POST',
      body: JSON.stringify({
        kind: 'support', game: gameId, subject: 'Hand dispute · ' + comparison,
        message: 'Player-supplied commitment ' + (commitment ?? 'unavailable') + '\n' + message,
      }),
    }), id);
  }
  if (/^cases(\/[^/]+)?$/.test(path)) return cases(db, req, id);
  if (!post && path === 'account/sessions') {
    const sessions = await db
      .prepare(
        "SELECT id,created_at createdAt,expires_at expiresAt,coalesce(device,'Unknown') device,coalesce(browser,'Unknown') browser FROM sessions LEFT JOIN session_devices ON session_id=id WHERE player_id=? AND expires_at>datetime('now') ORDER BY created_at DESC LIMIT 100"
      )
      .bind(id)
      .all();
    const info = await db
      .prepare(
        `SELECT verified_email=email verified,recovery_hash IS NOT NULL recovery FROM players LEFT JOIN player_security ON player=id WHERE id=?`
      )
      .bind(id)
      .first();
    return success({
      sessions: sessions.results.map(s => ({ ...s, current: s.id === payload.sessionId })),
      emailVerified: !!info?.verified,
      recoveryKeySet: !!info?.recovery,
      emailAvailable: !!env.EMAIL,
      emailRestricted: env.ENVIRONMENT === 'staging' && !!env.EMAIL,
    });
  }
  if (path === 'account/notifications') {
    if (post) {
      const values = z
        .object({ support: z.boolean(), tournaments: z.boolean() })
        .strict()
        .safeParse(await read());
      if (!values.success)
        return failure(
          400,
          'Expected support and tournaments booleans',
          'INVALID_PREFERENCES',
          String(values.error.issues[0]?.path[0] ?? 'preferences')
        );
      const saved = await db
        .prepare(
          `INSERT INTO mail_preferences(player,address,support,tournaments)
        SELECT p.id,p.email,?,? FROM players p JOIN player_security s ON s.player=p.id AND s.verified_email=p.email WHERE p.id=?
        ON CONFLICT(player) DO UPDATE SET address=excluded.address,support=excluded.support,tournaments=excluded.tournaments`
        )
        .bind(Number(values.data.support), Number(values.data.tournaments), id)
        .run();
      if (!saved.meta.changes) return failure(409, 'Verify your email first','EMAIL_VERIFICATION_REQUIRED');
    }
    const row = await db
      .prepare(
        'SELECT support,tournaments FROM mail_preferences JOIN players ON id=player AND address=email WHERE player=?'
      )
      .bind(id)
      .first();
    return success({ support: !!row?.support, tournaments: !!row?.tournaments });
  }
  if (post && path === 'account/revoke') {
    const data = z
      .object({ sessionId: z.union([z.string().uuid(), z.literal('others'), z.literal('all')]) })
      .strict()
      .safeParse(await read());
    if (!data.success) return invalid('sessionId');
    const target = data.data.sessionId;
    const result = await db
      .prepare(
        "DELETE FROM sessions WHERE player_id=? AND (?='all' OR (?='others' AND id<>?) OR id=?) RETURNING id"
      )
      .bind(id, target, target, payload.sessionId, target)
      .all<{id:string}>();
    await disconnectSessions(env.LOBBY_COORDINATOR, id, result.results.map(row => row.id));
    return success({ revoked: result.results.length });
  }
  if (post && ['account/verify', 'account/recovery-key'].includes(path)) {
    const data = z
      .object({ password: z.string().max(1000) })
      .strict()
      .safeParse(await read());
    if (!data.success) return invalid('password');
    const account = await authenticate(db, { username: id, password: data.data.password }, id);
    if (!account) return failure(403, 'Password required','PASSWORD_REQUIRED','password');
    if (path === 'account/verify') {
      return (await deliver(env, id, account.email, 'verify'))
        ? success({ sent: true })
        : env.ENVIRONMENT === 'staging' && env.EMAIL
          ? failure(
              503,
              'Delivery unavailable. Staging requires an approved recipient.',
              'STAGING_DELIVERY_UNAVAILABLE'
            )
          : failure(503, 'Email delivery unavailable');
    }
    const key = random();
    const saved = await db
      .prepare(
        `INSERT INTO player_security(player,recovery_hash) SELECT id,? FROM players WHERE id=? AND password_hash=?
      ON CONFLICT(player) DO UPDATE SET recovery_hash=excluded.recovery_hash`
      )
      .bind(await digest(key), id, account.password_hash)
      .run();
    return saved.meta.changes ? success({ recoveryKey: key }) : denied();
  }
  if (post && path === 'account/confirm') {
    const data = z
      .object({ code })
      .strict()
      .safeParse(await read());
    if (!data.success)
      return failure(
        400,
        'Expected 48 lowercase hexadecimal characters',
        'INVALID_CODE_FORMAT',
        'code'
      );
    const hash = await digest(data.data.code);
    const updated = await db.batch([
      db
        .prepare(
          `INSERT INTO player_security(player,verified_email) SELECT c.player,c.email FROM security_codes c JOIN players p ON p.id=c.player
        WHERE c.player=? AND c.digest=? AND c.purpose='verify' AND c.expires>? AND c.email=p.email
        ON CONFLICT(player) DO UPDATE SET verified_email=excluded.verified_email`
        )
        .bind(id, hash, Date.now()),
      db
        .prepare("DELETE FROM security_codes WHERE player=? AND digest=? AND purpose='verify'")
        .bind(id, hash),
    ]);
    return updated[0]?.meta.changes
      ? success({ verified: true })
      : failure(400, 'Invalid or expired code', 'INVALID_OR_EXPIRED_CODE', 'code');
  }
  return failure(404, 'Unknown account request');
}
