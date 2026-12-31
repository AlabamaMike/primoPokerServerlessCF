# Phase 8A — Launch operations and automated safeguards

[Phase 8 roadmap](../../../PHASE_8_ROADMAP.md) · [Staff access](staff.md) · [Launch Review](phase-7f.md) · [Incident response](phase-6f.md)

Open **Live Health** in the administrator console for the current operational picture. Use **Operations** to investigate, **Costs** to adjust spending thresholds and **Launch Controls** for admission policy. The automatic wallet hold operates independently of Launch Controls. No signal approves a public launch or rolls back code.

## What the numbers mean

| Evidence | Timing and interpretation |
| --- | --- |
| Current activity | Online players, hands in the past hour and tournament counts come from the live directory. The visible tab refreshes every 30 seconds and on return to the page. A directory failure shows unknown counts. |
| Admission limits | UTC registrations and distinct seated players use the same counters as launch policy. Multiple tables use one player slot. An unset cap is unlimited. A cap at 90% utilization warns the operator. At capacity, existing admission checks still apply. |
| Wallet | The most recent hourly reconciliation must come from the current build and be no more than 90 minutes old. Missing, future, stale, pre-upgrade and legacy evidence show **Unknown**. Run a fresh reconciliation in Operations before making a decision. |
| Budget | Compare the current UTC month's forecast against the configured USD budget. A projection reaching 90% warns. A projection above the budget keeps the existing over-budget alert. Missing estimates are unknown. A forecast is an estimate and the [billing report](phase-4b.md) has the provider data. |
| Incidents | The last snapshot's alerts remain visible with its timestamp and build. They describe that snapshot. Check the live counters and refresh Operations before acting. |

## Comparing builds

The hourly job compares the newest two verified backend releases in the local environment. It excludes partial hours, the rollout hour, staff and background work, and disconnect buckets. It compares the first 24 full UTC hours of the new build as they accumulate with up to 24 full hours of the preceding build before rollout. The comparison closes after that window. A rollback without matching evidence, two proofs for the same version or missing proofs prevents a comparison.

Each API or Durable Object workload needs at least 50 samples and 200 estimated calls on **each** build. Wall time above 500 ms counts as slow. The initial alert thresholds are deliberately explicit so operators can evaluate them against staging traffic.

- Errors must reach at least five and the error rate must at least double and increase by at least one percentage point.
- The share of slow requests must at least double and increase by at least ten percentage points.

The observer samples successful calls and retains errors. Rates are estimates. A warning calls for investigation of the workload, traffic mix and release timeline. It does not establish causality. Lack of comparable samples is reported separately.

## Daily summary and privacy

Download the previous UTC day's aggregate JSON from Live Health. It includes builds, available and missing snapshot hours, hourly peaks, invocation coverage, estimated calls, recorded errors, estimated slow calls, the last sampled monthly forecast and hours per alert. An alert counted twice in one snapshot contributes one hour. Empty hours are unknown. Hourly peaks can miss brief spikes.

Only the staff origin serves `GET /api/admin/operations/live`. Use `?daily=1` for the summary. The tab fetches the daily data on entry, manual refresh and UTC rollover, avoiding a daily scan on every refresh. Access requires an administrator session and creates an audit entry. Other staff roles receive 403, unauthenticated requests get 401 and the player origin returns 404. The response excludes player identifiers, individual balances, raw requests and recovery bookmarks.

## Staff email

On the production staff origin, sign in with your dedicated administrator account. Complete MFA enrollment under **Security**. Open **Live Health → Verify staff mailbox**, enter your staff address and confirm the send. Use **Enter verification code** to paste the single-use code within 15 minutes. Check that the status changes to **verified**. Only the requesting administrator can confirm that code. No addresses are imported from players or GitHub.

The mailer rejects addresses associated with players. It checks the recipient's current administrator role, expiration and verification again at dispatch. Removing a mailbox clears its pending deliveries. Offboarding deletes queued messages. Keep staff and player mailboxes separate. No address, code, player ID or individual balance appears in the health report. The private contact table holds the delivery address and only a digest of the temporary code.

* The hourly snapshot runs at minute 07 UTC. The mail worker runs every ten minutes. After verification it queues one previous-day summary per UTC day for that mailbox. The first check of a new day normally sends it around 00:00 UTC. Counts are aggregates, with missing coverage identified.
* A newly observed incident sends one message per affected category enabled under **Costs**. Repeated samples of the same active category are suppressed. The first fresh clear observation sends a recovery. Stale data cannot clear an incident. A separate alert covers missing or stale monitoring. Keep the independent GitHub health workflow enabled in case the Worker stops running.
* **Accepted** means Cloudflare accepted the message. Inspect provider delivery and failure metrics under **Costs** for subsequent delivery issues. A definite rate-limit rejection gets up to two more attempts, ten minutes apart. Blocked recipients and ambiguous submissions receive no automatic retry. A claim without an acknowledgment becomes **uncertain** after 15 minutes. Review Cloudflare delivery events and the five most recent delivery states in Live Health before intervening. The queue protects concurrent workers and scheduled retries. It cannot guarantee inbox receipt.
* Staff messages use the existing security sender. Mail counters record accepted, blocked and failed submissions. Tests use a disposable administrator, a reserved invalid address and an isolated transport. No test calls the production mail provider.

## Wallet containment and release

Two independent signed checks of the authoritative wallet within 60 seconds must both show a discrepancy, invalid balance, history anomaly or mismatch between gross and available plus held chips. The hourly reconciliation immediately requests confirmation on a first failure. A repeated request ID, an old observation, missing telemetry or incomplete legacy history alone cannot trigger containment. An operator reading the dashboard cannot trigger it either.

The wallet persists the incident before returning. It refuses new reservations, withdrawals, deposits, transfers, payment approvals, rake collection, promotional credits and new point awards and redemptions. Existing seat settlement, refunds, expiration, balance reads, ledger inspection and audited correction remain available. A committed reservation can be replayed safely. Leave active tables and tournaments time to settle. Manual launch restrictions still apply.

1. Inspect **Live Health → Wallet safety hold** and the latest **Operations** reconciliation. A missing wallet status is unknown. Inspect pending operations and the ledger before changing balances. Follow [the recovery runbook](phase-6f.md) for investigation and corrections.
2. Confirm the repair and record what changed. Select **Review release**, supply the remediation reason and confirm. Only an administrator can request release. The wallet recomputes the ledger inside its serialized operation. A different incident or an unresolved mismatch returns 409. A healthy snapshot alone never removes a hold.
3. Confirm that the hold cleared and inspect the audit entry. A pending audit outcome requires investigation after a lost response. Refresh live status before trying again. Review any separate Launch Controls freeze independently.
4. Before rollback to a version without automatic containment, preserve a manual freeze if a hold is active or status is unknown. Keep the additive D1 tables and wallet safety records. The pre-promotion checks reject an active containment alert.

## Staff API and staging

Use the existing staff session and origin checks. The player API has no access. Read `GET /api/admin/operations/live?daily=1` for the snapshot, summary and private `safety` controls. Send JSON to `POST /api/admin/operations/control`.

| Action | Additional fields | Result |
|---|---|---|
| verify | address | Request a code for the signed-in administrator. Allow a minute between requests. |
| confirm | code | Verify a pending staff address once. |
| remove | none | Delete the staff contact and its queue. |
| release | incident, reason | Recheck and release only the named hold. The reason must contain 5–300 characters. |

The release pipeline applies additive migration `0029_staff_delivery.sql` on staging first. It races signups and table joins for the last available slot. A short-lived staging account exercises the delivery queue and verification, rejection, retry and recovery paths. The staging recovery exercise uses a new wallet with an isolated storage bookmark. It checks old and repeated evidence, new funding refusal, refund and settlement replay, wrong-incident refusal and audited release, then deletes the fixture. The request cannot specify a wallet, clock, address or reconciliation result for these exercises. Neither test is available in production.
