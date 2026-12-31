import { launchDigest } from './launch';

export const campaignPattern = /^[A-Z0-9][A-Z0-9_-]{3,23}$/;
export const referralPattern = /^[a-f0-9]{20}$/;

// Only use this conservative mailbox grouping for award eligibility.
// Account login, verification and email delivery keep the original address.
export function mailboxKey(email: string) {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  let local = address.slice(0, at).split('+')[0]!;
  let domain = address.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replaceAll('.', '');
  return launchDigest('promo-mailbox-v1:' + local + '@' + domain);
}

export const permitted = (column: string) => `NOT EXISTS(SELECT 1 FROM account_restrictions b
  WHERE b.player_id=${column} AND b.type='BAN' AND b.status='ACTIVE'
  AND (b.expires_at IS NULL OR b.expires_at>unixepoch()*1000))`;

// Used in both the registration decision and the conditional player insert.
// The following attribution write is in the same D1 batch as invite redemption.
export async function signupAttribution(
  db: D1Database,
  body: { email: string; campaignCode?: unknown; referralCode?: unknown }
) {
  const campaign =
    typeof body.campaignCode === 'string' ? body.campaignCode.trim().toUpperCase() : null;
  const code =
    typeof body.referralCode === 'string' ? body.referralCode.trim().toLowerCase() : null;
  const badCampaign = body.campaignCode !== undefined && (!campaign || !campaignPattern.test(campaign));
  const badReferral = body.referralCode !== undefined && (!code || !referralPattern.test(code));
  if (badCampaign || badReferral)
    return { invalid: true, field: badCampaign && badReferral ? undefined : badCampaign ? 'campaignCode' : 'referralCode' };
  if (!campaign && !code) return { gate: '', values: () => [], write: () => [] };
  const mailbox = await mailboxKey(body.email);
  let sponsor: string | null = null,
    email: string | null = null;
  if (code) {
    const owner = await db
      .prepare(
        'SELECT c.owner,c.mailbox,p.email FROM referral_codes c JOIN players p ON p.id=c.owner WHERE c.code=?'
      )
      .bind(code)
      .first<{ owner: string; mailbox: string; email: string }>();
    if (!owner || mailbox === owner.mailbox || (await mailboxKey(owner.email)) !== owner.mailbox)
      return { invalid: true, field: 'referralCode' };
    sponsor = owner.owner;
    email = owner.email;
  }
  const gate = `WHEN ? IS NOT NULL AND NOT EXISTS(SELECT 1 FROM promo_campaigns c WHERE c.code=? AND c.paused=0
    AND c.starts<=? AND c.ends>? AND (SELECT count(*) FROM promo_awards w WHERE w.campaign=c.code)<c.capacity) THEN 'CAMPAIGN_INVALID'
    WHEN ? IS NOT NULL AND EXISTS(SELECT 1 FROM promo_campaigns c WHERE c.code=?
      AND (SELECT count(*) FROM promo_awards w WHERE w.campaign=c.code AND w.sponsor=?)>=c.per_sponsor) THEN 'ATTRIBUTION_INVALID'
    WHEN ? IS NOT NULL AND NOT EXISTS(SELECT 1 FROM referral_codes c JOIN players p ON p.id=c.owner
      JOIN player_security s ON s.player=p.id AND s.verified_email=p.email
      WHERE c.code=? AND p.email=? AND ${permitted('c.owner')}) THEN 'REFERRAL_INVALID'`;
  return {
    gate,
    values: (now: number) => [campaign, campaign, now, now, sponsor, campaign, sponsor, code, code, email],
    write: (id: string, now: number) => [
      db
        .prepare(
          `INSERT INTO acquisitions(player,sponsor,campaign,mailbox,joined)
      SELECT id,?,?,?,? FROM players WHERE id=?`
        )
        .bind(sponsor, campaign, mailbox, now, id),
    ],
  };
}
