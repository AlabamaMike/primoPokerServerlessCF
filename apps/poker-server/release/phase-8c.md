# Phase 8C | Acquisition, referrals and onboarding

The backend supports attribution immediately. An administrator must create a campaign to offer play chips. Deploying the Worker creates no offers, sends no invitations and changes no existing balances.

## Player integration

1. Fetch `GET /api/referrals` with a player bearer token. Show the player's referral totals, current enrollment, reward receipt and active offers. Show chip amounts and expiry from the response. An offer has limited capacity and signup does not reserve a reward.
2. After email verification, call `POST /api/referrals/code` with `{}`. Repeating the request returns the same personal code. Fetch the dashboard again for share links that include the personal code. Resolve each returned link against the **player web origin**.
3. On arrival, retain the two optional query fields in the signup flow. Keep codes out of analytics and third-party referrers. Clear the address bar query after capture. Let the new player review the codes and send them with `POST /api/auth/register`. Omit absent fields. The three codes have different purposes.
4. After signup, guide players through email verification and qualifying play. Fetch progress after hands settle. Call `POST /api/referrals/claim` with `{}` once eligible. Display the returned receipt and refresh wallet balance and transaction history. An approved referral bonus is credited to the sponsor in the same wallet operation.
5. Clear signup codes on success or cancellation. Never reuse codes from a previous player session. Never call claim on a sponsor's behalf.

| Registration field | Meaning |
| --- | --- |
| `inviteCode` | Existing [launch access](phase-7a.md) rule. A referral cannot bypass invite-only registration. |
| `referralCode` | Twenty hexadecimal characters. Registration trims whitespace and lowercases the code. Share the lowercase form. Identifies the sponsor. Without a campaign this records attribution only. |
| `campaignCode` | A 4–24 character code. Starts with a letter or digit and permits letters, digits, underscores and hyphens. Case insensitive. Without a referral only the welcome amount applies. |

```js
const shareUrl = new URL(offer.link, window.location.origin).href
const params = new URL(location.href).searchParams
const attribution = Object.fromEntries(
  ['referralCode', 'campaignCode']
    .filter(k => params.get(k)?.trim())
    .map(k => [k, params.get(k).trim()])
)
// Merge attribution into the registration body alongside any launch invite.
```

The signup batch commits the account, optional launch redemption and attribution together. Existing accounts cannot add or replace attribution. A personal link can be shared outside a campaign. For a reward-bearing referral, use the campaign-specific link with both codes. If `referralLimitReached` is true, the offer link contains only the campaign code. Label this as a direct offer.

### Eligibility and receipts

The default requires five qualifying hands against at least two different opponents among the latest 100 hands since enrollment. Only settled public cash hands count. The new player and an opponent must each voluntarily commit chips. Forced actions, incomplete histories, private rooms, clubs, tournaments and hands involving the referrer cannot satisfy the requirement on their own. The record must be available when the claim is made. The backend counts play directly from hand records. No action data or opponent identifiers appear in the referral response.

The registration mailbox must be verified. With referrals, the sponsor also needs a verified mailbox. Case, plus aliases and Gmail dot or domain variants are grouped for eligibility. This limits common reuse and self-referrals. It cannot establish real-world identity. Rewards require separate accounts, one claim per player and normalized mailbox across campaigns, and remaining campaign and sponsor capacity. A ban prevents new claims. Maintenance or a financial freeze blocks new payments.

| Field in `data` | Interpretation |
| --- | --- |
| `referralCode`, `link` | Null until code issuance. Links are relative to the web app. |
| `stats` | Personal signup count, paid referral conversions and chips earned. |
| `campaigns` | Current offers with UTC millisecond start and end, welcome chips, referral bonus, cap per sponsor and link. |
| `conditions` | Required hands, opponents and recent-hand window. |
| `enrollment` | Null or campaign code, referred flag, verification status and capped play progress. A qualified progress flag concerns play only. |
| `award` | Null or the same receipt shape as claim. `pending` means capacity is reserved. `paid` includes the welcome transaction ID and time. Only the owner's details are included. |

A successful claim returns `{campaignCode,status,amount,transactionId,paidAt}` inside `data`. The amount is the new player's welcome credit. Both credits use wallet transaction type `adjustment` and descriptions such as “Welcome reward · SPRING” and “Referral reward · SPRING”. Neither credit consumes the deposit allowance.

| HTTP | Code or action |
| --- | --- |
| 400 | `ATTRIBUTION_INVALID` at registration. Highlight the returned `error.field`. Show a form-level message only if the response omits the field. Let the player correct or remove the code. |
| 401 | Sign in to use private referral routes. |
| 403 | `VERIFICATION_REQUIRED`. Verify the original mailbox. |
| 409 | `PLAY_REQUIRED` or `REWARD_UNAVAILABLE`. Refresh the dashboard. Enrollment alone does not entitle the player to chips. |
| 429 | Progress checks and qualification share a 30-per-minute player budget. Respect Retry-After. |
| 503 | Respect maintenance and financial freeze responses. For `AWARD_PENDING`, refresh the receipt and retry the same empty claim. Never substitute a deposit. |

### Registration error examples

| Input | `error.field` |
| --- | --- |
| Both codes have valid formats but neither exists | `referralCode` |
| A valid referral and an unknown campaign | `campaignCode` |
| Only one code has a malformed value | The malformed field |
| Both codes are malformed, or the sponsor has reached the campaign’s per-sponsor limit | Omitted |

Registration checks syntax first. When both formats are valid, the server looks up the referral before checking the campaign. An error on the referral leaves the campaign unverified.

## Dedicated staff console

Only administrators can open **Acquisition**. The player API has no staff routes. Campaign creation and pause changes require an audit reason and confirmation.

- Enter a short public title and a unique code. Dates in the console are local. Start immediately or schedule a start. Enrollment and new claims close at the same end time, up to 90 days ahead. Allow enough time for verification and play.
- Set 1–2,000 welcome chips, 0–2,000 sponsor chips, 1–10,000 total awards and 1–50 conversions per sponsor. Maximum issuance is capacity multiplied by the sum of both credits. Check the displayed maximum before confirming. Up to 25 unexpired campaigns can coexist. Codes, dates and amounts are immutable. Pause to stop new exposure. Existing reservations retain their original terms.
- Review 30 UTC signup dates by campaign and channel. Verification reflects current mailbox status. Qualified counts include pending reservations. Conversion divides paid claims by signups in that cohort. Organic and referral-only signups have no campaign award. Referral statistics expose no list of referred accounts.
- The lifetime campaign ledger compares counts and separate welcome and referral totals with durable wallet counters. A pending acknowledgement may be retried by the player or the ten-minute job. Each run processes up to ten outstanding receipts. For a persistent discrepancy pause the campaign and review the ledger and audit trail before taking corrective action. Never manually repeat an award.

The staff service uses `GET /api/admin/acquisition?offset=0` for the aggregate report with 25 campaigns per page. `POST /api/admin/acquisition` accepts a create command with `action`, `code`, `title`, optional `starts`, `ends`, `welcome`, `bonus`, `capacity`, `perSponsor` and `reason`. A pause command takes `action: "pause"`, `code`, `revision`, `paused` and `reason`. On a 409 refresh before editing.

## Release and recovery

Migration `0027_acquisition.sql` adds four tables and supporting indexes. Campaigns are empty on initial deployment. The signed wallet service stores both entries, the campaign totals and a permanent receipt together. D1 stores the reservation before posting and acknowledges the returned transaction IDs. A retry after response loss cannot pay twice. The admin report compares those independent stores. Consult [recovery procedures](phase-6f.md) before a restore. Pause campaigns, reconcile pending credits and retain the additive tables and wallet receipts during rollback.
