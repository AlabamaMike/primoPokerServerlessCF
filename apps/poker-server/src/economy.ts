import { z } from 'zod';
import {
  EarnSchema,
  RedeemSchema,
  RefundSchema,
  premiumStyle,
  rewardOffers,
} from '@primo-poker/shared';
import {
  challengeBoard,
  cosmetics,
  launchError,
  readLaunch,
  sendWallet,
  type EconomyCommand,
} from '@primo-poker/persistence';
import { success, failure } from './cases';
import { lobby } from './inbox';
import type { PromotionEnv } from './acquisition';

type Env = Pick<PromotionEnv, 'DB' | 'WALLET_DO' | 'WALLET_HMAC_SECRET'>;
const uuid = z.string().uuid();
const reason = z.string().trim().min(5).max(300);
const change = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('policy'),
      enabled: z.boolean(),
      revision: z.number().int().nonnegative(),
      review: z.string().trim().min(5).max(160).nullable(),
      idempotencyKey: uuid,
      reason,
    })
    .strict(),
  z
    .object({
      action: z.literal('grant'),
      player: uuid,
      points: z.number().int().min(1).max(5000),
      idempotencyKey: uuid,
      reason,
    })
    .strict(),
]);
async function wallet(env: Env, cmd: EconomyCommand) {
  const ns = env.WALLET_DO;
  const response = await sendWallet(
    ns.get(ns.idFromName('global-wallet')),
    new Request('https://wallet/wallet/economy', { method: 'POST', body: JSON.stringify(cmd) }),
    env
  );
  if (response.status >= 500 || response.status === 401) throw Error('Economy service unavailable');
  return response;
}
export async function sweepEconomy(env: Env) {
  const r = await wallet(env, { action: 'sweep' });
  await r.body?.cancel();
  if (!r.ok) throw Error('Economy sweep failed');
}
export async function playerEconomy(req: Request, env: PromotionEnv, player: string, path: string) {
  if (new URL(req.url).search) return failure(400, 'Unexpected filter', 'INVALID_QUERY');
  if (req.method === 'GET' && path === 'economy') {
    const res = await wallet(env, { action: 'account', player });
    if (!res.ok) return res;
    const { data } = await res.json<{ data: object }>();
    return success({
      ...data,
      offers: rewardOffers,
      premiumStyle,
      refundHours: 24,
      checkout: false,
      rewards: cosmetics.map(c => ({ rewardId: c.id, points: 50 })),
    });
  }
  if (req.method !== 'POST' || !['economy/earn', 'economy/redeem', 'economy/refund'].includes(path))
    return failure(404, 'Unknown economy route', 'NOT_FOUND');
  const issue = launchError((await readLaunch(env.DB, player)).status, undefined, true);
  if (issue) return failure(issue.status, issue.message, issue.code);
  const raw = await req.json().catch(() => null);
  const invalid = () =>
    failure(400, 'Check the product, price and request identifiers', 'INVALID_ECONOMY_INPUT');
  if (path === 'economy/earn') {
    const result = EarnSchema.safeParse(raw);
    if (!result.success) return invalid();
    if (!cosmetics.some(c => c.id === result.data.rewardId))
      return failure(409, 'Invalid reward', 'REWARD_INVALID');
    const res = await lobby(env).fetch('https://internal/progression', {
      method: 'POST',
      body: JSON.stringify({ player }),
    });
    if (!res.ok) throw Error('Progress unavailable');
    const { challenges } = await res.json<{ challenges: Parameters<typeof challengeBoard>[0] }>();
    if (!challengeBoard(challenges, Date.now()).inventory.some(i => i.id === result.data.rewardId))
      return failure(409, 'Unlock the challenge cosmetic first', 'REWARD_LOCKED');
    return wallet(env, { action: 'earn', player, rewardId: result.data.rewardId });
  }
  if (path === 'economy/refund') {
    const result = RefundSchema.safeParse(raw);
    if (!result.success) return invalid();
    return wallet(env, { action: 'refund', player, ...result.data });
  }
  const result = RedeemSchema.safeParse(raw);
  if (!result.success) return invalid();
  return wallet(env, { action: 'redeem', player, ...result.data });
}

export async function staffEconomy(req: Request, env: Env, actor: string) {
  const db = env.DB;
  if (new URL(req.url).search) return failure(400, 'Unexpected filter', 'INVALID_QUERY');
  if (req.method === 'GET') {
    await db
      .prepare(
        "INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome) VALUES(?,?,?,'admin','economy','','','{}','read')"
      )
      .bind(crypto.randomUUID(), Date.now(), actor)
      .run();
    return wallet(env, { action: 'report' });
  }
  if (req.method !== 'POST') return failure(405, 'Method not allowed');
  const parsed = change.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return failure(400, 'Check the request, review reference and reason', 'INVALID_ECONOMY_INPUT');
  const { reason: note, ...cmd } = parsed.data;
  const target = cmd.action === 'grant' ? cmd.player : '';
  if (cmd.action === 'policy' && cmd.enabled && !cmd.review)
    return failure(400, 'Terms review reference required', 'REVIEW_REQUIRED');
  if (cmd.action === 'grant') {
    const issue = launchError((await readLaunch(db)).status, undefined, true);
    if (issue) return failure(issue.status, issue.message, issue.code);
    if (!(await db.prepare('SELECT 1 FROM players WHERE id=?').bind(target).first()))
      return failure(404, 'Player not found', 'PLAYER_NOT_FOUND');
  }
  // Audit intent before sending a grant. A timeout after commit is recovered by replaying the same key.
  const action = 'economy/' + cmd.action,
    details = JSON.stringify(cmd),
    id = cmd.idempotencyKey;
  await db
    .prepare(
      `INSERT INTO staff_audit(id,created,actor,role,action,target,reason,details,outcome)
 VALUES(?,?,?,'admin',?,?,?,?,'pending') ON CONFLICT(id) DO NOTHING`
    )
    .bind(id, Date.now(), actor, action, target, note, details)
    .run();
  const previous = await db
    .prepare(
      `SELECT result FROM staff_audit WHERE id=? AND actor=? AND
 action=? AND target=? AND reason=? AND details=?`
    )
    .bind(id, actor, action, target, note, details)
    .first<{ result: string | null }>();
  if (!previous) return failure(409, 'Request key already used', 'ECONOMY_KEY_USED');
  if (previous.result) {
    const { status, body } = JSON.parse(previous.result);
    return Response.json(body, { status });
  }
  const res = await wallet(env, cmd);
  const body = await res.json();
  await db
    .prepare("UPDATE staff_audit SET outcome=?,result=? WHERE id=? AND outcome='pending'")
    .bind(res.ok ? 'applied' : 'rejected', JSON.stringify({ status: res.status, body }), id)
    .run();
  return Response.json(body, { status: res.status });
}
