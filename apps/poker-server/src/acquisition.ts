import { z } from 'zod';
import {
  campaignPattern,
  launchError,
  mailboxKey,
  permitted,
  readLaunch,
  sendWallet,
} from '@primo-poker/persistence';
import { failure, success } from './cases';
import { lobby, type InboxEnv } from './inbox';

export type PromotionEnv = InboxEnv & {
  WALLET_DO: DurableObjectNamespace;
  WALLET_HMAC_SECRET: string;
};
type Award = {
  player: string;
  sponsor: string | null;
  campaign: string;
  welcome: number;
  bonus: number;
  paid: number | null;
  welcome_tx: string | null;
  bonus_tx: string | null;
};
type Totals = { count: number; welcome: number; bonus: number };
type Campaign = {
  code: string;
  title: string;
  starts: number;
  ends: number;
  welcome: number;
  bonus: number;
  capacity: number;
  perSponsor: number;
  paused: number;
  revision: number;
};
type Enrollment = {
  campaign: string | null;
  sponsor: string | null;
  mailbox: string;
  joined: number;
  email: string;
  verified: number;
  sponsorEmail: string | null;
  sponsorMailbox: string | null;
  sponsorVerified: number;
};
const windowOpen = 'c.paused=0 AND c.starts<=? AND c.ends>?';
const campaignFields =
  'c.code,c.title,c.starts,c.ends,c.welcome,c.bonus,c.capacity,c.per_sponsor perSponsor,c.paused,c.revision';
const day = 86400000;
const conditions = { hands: 5, opponents: 2, window: 100 };
const verifyError = () =>
  failure(403, 'Verify your registration email first', 'VERIFICATION_REQUIRED');
const conflict = () =>
  failure(409, 'Reward unavailable for this account or campaign', 'REWARD_UNAVAILABLE');
const info = (a: Award) => ({
  campaignCode: a.campaign,
  status: a.paid ? 'paid' : 'pending',
  amount: a.welcome,
  transactionId: a.welcome_tx,
  paidAt: a.paid,
});

async function wallet<T>(env: PromotionEnv, body: object) {
  const ns = env.WALLET_DO;
  const res = await sendWallet(
    ns.get(ns.idFromName('global-wallet')),
    new Request('https://wallet/wallet/promotions', { method: 'POST', body: JSON.stringify(body) }),
    env
  );
  if (!res.ok) throw Error('Promotion ledger unavailable');
  return (await res.json<{ data: T }>()).data;
}

// Reserved amounts and recipients are immutable. A crash between the wallet
// commit and D1 acknowledgement replays the permanent receipt on retry.
async function deliver(env: PromotionEnv, a: Award) {
  if (a.paid) return a;
  const { player, sponsor, campaign, welcome, bonus } = a;
  const receipt = await wallet<{ welcomeTx: string; bonusTx: string | null; paid: number }>(env, {
    action: 'award',
    player,
    sponsor,
    campaign,
    welcome,
    bonus,
  });
  if (!receipt.welcomeTx || !receipt.paid || Boolean(bonus) !== Boolean(receipt.bonusTx))
    throw Error('Incomplete promotion receipt');
  await env.DB.prepare(
    'UPDATE promo_awards SET paid=?,welcome_tx=?,bonus_tx=? WHERE player=? AND paid IS NULL'
  )
    .bind(receipt.paid, receipt.welcomeTx, receipt.bonusTx, player)
    .run();
  return { ...a, paid: receipt.paid, welcome_tx: receipt.welcomeTx, bonus_tx: receipt.bonusTx };
}

export async function retryPromotions(env: PromotionEnv) {
  const pending = await env.DB.prepare(
    'SELECT * FROM promo_awards WHERE paid IS NULL ORDER BY reserved LIMIT 10'
  ).all<Award>();
  if (!pending.results.length || launchError((await readLaunch(env.DB)).status, undefined, true))
    return;
  for (const row of pending.results) {
    try {
      await deliver(env, row);
    } catch {
      console.warn('Promotion receipt pending');
    }
  }
}

const getAward = (db: D1Database, id: string) =>
  db.prepare('SELECT * FROM promo_awards WHERE player=?').bind(id).first<Award>();
async function enrollment(db: D1Database, id: string) {
  return db
    .prepare(
      `SELECT a.campaign,a.joined,a.sponsor,a.mailbox,p.email,coalesce(s.verified_email=p.email,0) verified,
    r.mailbox sponsorMailbox,v.email sponsorEmail,coalesce(t.verified_email=v.email,0) sponsorVerified
    FROM acquisitions a JOIN players p ON p.id=a.player LEFT JOIN player_security s ON s.player=p.id
    LEFT JOIN referral_codes r ON r.owner=a.sponsor LEFT JOIN players v ON v.id=r.owner
    LEFT JOIN player_security t ON t.player=r.owner WHERE a.player=?`
    )
    .bind(id)
    .first<Enrollment>();
}

async function progress(env: PromotionEnv, player: string, e: Enrollment) {
  const response = await lobby(env).fetch('https://internal/qualification', {
    method: 'POST',
    body: JSON.stringify({ player, sponsor: e.sponsor, joined: e.joined }),
  });
  if (response.status === 429) return response;
  if (!response.ok) throw Error('Play history unavailable');
  const { hands, opponents } = await response.json<{ hands: number; opponents: number }>();
  return {
    hands: Math.min(conditions.hands, hands),
    opponents: Math.min(conditions.opponents, opponents),
    qualified: hands >= conditions.hands && opponents >= conditions.opponents,
  };
}

async function claim(env: PromotionEnv, id: string) {
  const db = env.DB;
  let award = await getAward(db, id);
  if (award?.paid) return success(info(award));
  const { status } = await readLaunch(db, id);
  const block = launchError(status, undefined, true);
  if (block) return failure(block.status, block.message, block.code);
  if (!award) {
    const e = await enrollment(db, id);
    if (!e?.campaign) return conflict();
    if (!e.verified || (await mailboxKey(e.email)) !== e.mailbox) return verifyError();
    if (
      e.sponsor &&
      (!e.sponsorVerified ||
        !e.sponsorEmail ||
        e.sponsorMailbox === e.mailbox ||
        (await mailboxKey(e.sponsorEmail)) !== e.sponsorMailbox)
    )
      return conflict();
    const played = await progress(env, id, e);
    if (played instanceof Response) return played;
    if (!played.qualified)
      return failure(409, 'Complete the qualifying cash hands first', 'PLAY_REQUIRED');
    // The conditional insert is the single admission point for both limits.
    // Even in-flight reservations debit the campaign and sponsor quotas.
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO promo_awards(player,mailbox,campaign,sponsor,welcome,bonus,reserved)
      SELECT a.player,a.mailbox,c.code,a.sponsor,c.welcome,CASE WHEN a.sponsor IS NULL THEN 0 ELSE c.bonus END,?
      FROM acquisitions a JOIN promo_campaigns c ON c.code=a.campaign
      JOIN players p ON p.id=a.player JOIN player_security s ON s.player=p.id AND s.verified_email=p.email
      WHERE a.player=? AND p.email=? AND coalesce((SELECT max(revision) FROM launch_revisions),0)=?
      AND ${windowOpen} AND ${permitted('a.player')}
      AND (a.sponsor IS NULL OR (${permitted('a.sponsor')} AND EXISTS(
        SELECT 1 FROM players v JOIN player_security t ON t.player=v.id AND t.verified_email=v.email
        WHERE v.id=a.sponsor AND v.email=?)
        AND (SELECT count(*) FROM promo_awards r WHERE r.campaign=c.code AND r.sponsor=a.sponsor)<c.per_sponsor))
      AND (SELECT count(*) FROM promo_awards r WHERE r.campaign=c.code)<c.capacity
      ON CONFLICT DO NOTHING`
      )
      .bind(now, id, e.email, status.revision, now, now, e.sponsorEmail)
      .run();
    award = await getAward(db, id);
    if (!award) return conflict();
  }
  try {
    return success(info(await deliver(env, award)));
  } catch {
    return failure(503, 'Award reserved. Retry the same claim.', 'AWARD_PENDING', undefined, 10);
  }
}

export async function referrals(req: Request, env: PromotionEnv, id: string, path: string) {
  if (new URL(req.url).search) return failure(400, 'Unexpected query', 'INVALID_QUERY');
  const db = env.DB;
  const post = req.method === 'POST';
  if (
    post &&
    !z
      .object({})
      .strict()
      .safeParse(await req.json().catch(() => null)).success
  )
    return failure(400, 'Send an empty object', 'INVALID_INPUT');
  if (path === 'referrals/claim' && post) return claim(env, id);
  if (path === 'referrals/code' && post) {
    const account = await db
      .prepare(
        `SELECT p.email FROM players p JOIN player_security s ON s.player=p.id AND s.verified_email=p.email
      WHERE p.id=? AND ${permitted('p.id')}`
      )
      .bind(id)
      .first<{ email: string }>();
    if (!account) return verifyError();
    const code = crypto.randomUUID().replaceAll('-', '').slice(0, 20);
    const key = await mailboxKey(account.email);
    await db
      .prepare(
        'INSERT INTO referral_codes(owner,code,mailbox,created) VALUES(?,?,?,?) ON CONFLICT DO NOTHING'
      )
      .bind(id, code, key, Date.now())
      .run();
    const stored = await db
      .prepare('SELECT code FROM referral_codes WHERE owner=? AND mailbox=?')
      .bind(id, key)
      .first<string>('code');
    if (!stored) return conflict();
    return success({ referralCode: stored, link: '/?referralCode=' + stored });
  }
  if (path !== 'referrals' || post) return failure(405, 'Method not allowed');
  const now = Date.now();
  const [code, e, award, campaigns, stats] = await Promise.all([
    db.prepare('SELECT code FROM referral_codes WHERE owner=?').bind(id).first<string>('code'),
    enrollment(db, id),
    getAward(db, id),
    db
      .prepare(
        `SELECT ${campaignFields}, (SELECT count(*) FROM promo_awards w WHERE w.campaign=c.code AND w.sponsor=?) referred
      FROM promo_campaigns c WHERE ${windowOpen}
      AND (SELECT count(*) FROM promo_awards w WHERE w.campaign=c.code)<c.capacity ORDER BY c.ends,c.code LIMIT 25`
      )
      .bind(id, now, now)
      .all<Campaign & { referred: number }>(),
    db
      .prepare(
        `SELECT (SELECT count(*) FROM acquisitions WHERE sponsor=?) signups,count(*) conversions,
      coalesce(sum(bonus),0) earned FROM promo_awards WHERE sponsor=? AND paid IS NOT NULL`
      )
      .bind(id, id)
      .first(),
  ]);
  const played = e?.campaign && !award ? await progress(env, id, e) : null;
  if (played instanceof Response) return played;
  return success({
    referralCode: code,
    link: code ? '/?referralCode=' + code : null,
    stats,
    conditions,
    enrollment: e
      ? {
          campaignCode: e.campaign,
          referred: !!e.sponsor,
          verified: !!e.verified,
          progress: played,
        }
      : null,
    award: award ? info(award) : null,
    campaigns: campaigns.results.map(c => ({
      code: c.code,
      title: c.title,
      starts: c.starts,
      ends: c.ends,
      welcome: c.welcome,
      bonus: c.bonus,
      perSponsor: c.perSponsor,
      referralLimitReached: c.referred >= c.perSponsor,
      link:
        '/?campaignCode=' +
        c.code +
        (code && c.referred < c.perSponsor ? '&referralCode=' + code : ''),
    })),
  });
}

const codeSchema = z.string().trim().toUpperCase().regex(campaignPattern);
const reason = z.string().trim().min(3).max(300);
const command = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create'),
      code: codeSchema,
      title: z.string().trim().min(3).max(64),
      starts: z.number().int().positive().optional(),
      ends: z.number().int().positive(),
      welcome: z.number().int().min(1).max(2000),
      bonus: z.number().int().min(0).max(2000),
      capacity: z.number().int().min(1).max(10000),
      perSponsor: z.number().int().min(1).max(50),
      reason,
    })
    .strict(),
  z
    .object({
      action: z.literal('pause'),
      code: codeSchema,
      revision: z.number().int().positive(),
      paused: z.boolean(),
      reason,
    })
    .strict(),
]);

export function compareLedger(ledger: Totals, paid: Totals, pending: number) {
  if (pending) return 'pending';
  return ledger.count === paid.count &&
    ledger.welcome === paid.welcome &&
    ledger.bonus === paid.bonus
    ? 'matched'
    : 'mismatch';
}

type Log = (
  action: string,
  target: string,
  outcome?: string,
  note?: string,
  details?: string,
  id?: string
) => D1PreparedStatement;
export async function campaignAdmin(req: Request, env: PromotionEnv, log: Log) {
  const db = env.DB,
    now = Date.now(),
    params = new URL(req.url).searchParams;
  if (req.method === 'POST') {
    const parsed = command.safeParse(await req.json().catch(() => null));
    if (!parsed.success || params.size)
      return failure(
        400,
        'Invalid campaign',
        'INVALID_CAMPAIGN',
        String(parsed.success ? 'query' : (parsed.error.issues[0]?.path[0] ?? 'body'))
      );
    const input = parsed.data,
      edit = crypto.randomUUID();
    let write: D1PreparedStatement;
    if (input.action === 'create') {
      const start = input.starts ?? now;
      if (input.ends <= Math.max(now, start) || input.ends > now + 90 * day || start < now - 60000)
        return failure(400, 'Use a future end within 90 days', 'INVALID_CAMPAIGN', 'ends');
      write = db
        .prepare(
          `INSERT INTO promo_campaigns(code,title,starts,ends,welcome,bonus,capacity,per_sponsor,created,last_edit)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM promo_campaigns WHERE ends>?)<25
        ON CONFLICT(code) DO NOTHING`
        )
        .bind(
          input.code,
          input.title,
          start,
          input.ends,
          input.welcome,
          input.bonus,
          input.capacity,
          input.perSponsor,
          now,
          edit,
          now
        );
    } else {
      write = db
        .prepare(
          `UPDATE promo_campaigns SET paused=?,revision=revision+1,last_edit=?
        WHERE code=? AND revision=? AND ends>? AND paused<>?`
        )
        .bind(Number(input.paused), edit, input.code, input.revision, now, Number(input.paused));
    }
    const [changed] = await db.batch([
      write,
      log(
        'acquisition/' + input.action,
        input.code,
        'pending',
        input.reason,
        JSON.stringify(input),
        edit
      ),
      db
        .prepare(
          `UPDATE staff_audit SET outcome=CASE WHEN EXISTS(SELECT 1 FROM promo_campaigns WHERE code=? AND last_edit=?)
        THEN 'applied' ELSE 'rejected' END WHERE id=?`
        )
        .bind(input.code, edit, edit),
    ]);
    if (!changed?.meta.changes)
      return failure(409, 'Campaign unavailable, changed or at capacity', 'CAMPAIGN_CONFLICT');
    return success({
      code: input.code,
      revision: input.action === 'create' ? 1 : input.revision + 1,
    });
  }
  if (req.method !== 'GET') return failure(405, 'Method not allowed');
  const offset = Number(params.get('offset') ?? 0);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 100000 ||
    [...params.keys()].some(k => k !== 'offset')
  )
    return failure(400, 'Invalid campaign page', 'INVALID_QUERY');
  await log('acquisition', '').run();
  const since = Math.floor(now / day) * day - 29 * day;
  // Only grouped counts leave the staff service. Personal codes and all
  // player, wallet and transaction identifiers remain outside analytics.
  const [campaigns, cohorts] = await Promise.all([
    db
      .prepare(
        `SELECT ${campaignFields},count(w.player) reserved,count(w.paid) paid,
      coalesce(sum(CASE WHEN w.paid IS NOT NULL THEN w.welcome END),0) paidWelcome,
      coalesce(sum(CASE WHEN w.paid IS NOT NULL THEN w.bonus END),0) paidBonus
      FROM (SELECT * FROM promo_campaigns ORDER BY created DESC,code LIMIT 26 OFFSET ?) c
      LEFT JOIN promo_awards w ON w.campaign=c.code GROUP BY c.code ORDER BY c.created DESC,c.code`
      )
      .bind(offset)
      .all<Campaign & { reserved: number; paid: number; paidWelcome: number; paidBonus: number }>(),
    db
      .prepare(
        `SELECT date(p.created_at) day,a.campaign,
      CASE WHEN a.sponsor IS NOT NULL THEN 'referral' WHEN a.campaign IS NOT NULL THEN 'campaign' ELSE 'organic' END channel,
      count(*) signups,sum(coalesce(s.verified_email=p.email,0)) verified,count(w.reserved) qualified,count(w.paid) converted
      FROM players p LEFT JOIN acquisitions a ON a.player=p.id LEFT JOIN player_security s ON s.player=p.id
      LEFT JOIN promo_awards w ON w.player=p.id WHERE p.created_at>=?
      GROUP BY 1,2,3 ORDER BY 1 DESC,2,3`
      )
      .bind(new Date(since).toISOString().slice(0, 10))
      .all<{
        day: string;
        campaign: string | null;
        channel: string;
        signups: number;
        converted: number;
      }>(),
  ]);
  const page = campaigns.results.slice(0, 25);
  const ledger = page.length
    ? await wallet<Record<string, Totals>>(env, { action: 'totals', codes: page.map(c => c.code) })
    : {};
  return success({
    since,
    offset,
    hasMore: campaigns.results.length > 25,
    cohorts: cohorts.results.map(row => ({ ...row, conversion: row.converted / row.signups })),
    campaigns: page.map(c => {
      const posted = ledger[c.code]!;
      return {
        ...c,
        paused: !!c.paused,
        ledger: posted,
        reconciliation: compareLedger(
          posted,
          { count: c.paid, welcome: c.paidWelcome, bonus: c.paidBonus },
          c.reserved - c.paid
        ),
      };
    }),
  });
}
