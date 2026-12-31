# Phase 7F — Public launch preparation

The release adds an administrator review and updates the player API. Deploying the build, recording a decision and changing player access are separate actions. There is no automatic opening, announcement, staff enrollment or change to wallet policy.

## Frontend handoff

Use the player Worker. The existing authentication and response envelopes still apply. See the [matchmaking guide](phase-7c.md) and [launch controls](phase-7a.md).

| Observation | What the client should do |
| --- | --- |
| 1–2. Arrival and seat position | On `table_moved`, open a **new** socket at the destination and request state. Use the zero-based `players[].seatIndex` or `position`, including zero. A moved player with `awaitingArrival: true` has a reserved, funded position and receives no hand or blinds. An earlier spectator connection cannot confirm arrival. The disconnect grace is 30 seconds. Recheck membership and wallet if it elapses. |
| 3. Consent across sessions | Call `GET /api/matchmaking?tableId=<uuid>` with the player's token. Read `data.consolidation.enabled`. An ordinary join starts false. Null means there is no active public cash seat or the read failed. Check [currentSeat](phase-7c.md#check-the-live-seat) to distinguish those cases. The field is absent without the query. Global preferences continue to apply to future matched seats. |
| 4. Live updates | Listen on the notification socket for `matchmaking_changed`. A silent `kind: "refresh"` invalidates local state after preference, queue, cancellation or consent changes. Refetch status and the current seat as needed. Coalesce repeated events. Recheck on reconnect and never auto-accept a ticket. |
| 5. Empty Quick Seat tables | Immediate Quick Seat requires an occupied table. On 404 `NO_MATCH`, offer the queue or manual creation. If the opponent leaves during admission, refresh before retrying. Unused Quick Seat listings disappear when reservations and waiters clear. Explicitly targeted waitlists can still use an empty table. |
| 6. Invitations | In open mode, empty, unknown, expired, exhausted and revoked codes grant no cohort and allow ordinary registration. A valid code still redeems atomically. Omit the field when unused. In invite mode, require 32 lowercase hexadecimal characters. Closed registration always takes precedence over invitation checks. |
| 7. Statistics | Basic player statistics and leaderboards return 400 `INVALID_QUERY` with `error.field` for invalid parameters. For an inverted date range, highlight `endDate`. |
| 8. Offer preferences | Disabling `inApp.tables` suppresses new stored seat offers. Silent state refreshes still arrive. Show the offer from matchmaking status even if the inbox is empty. Existing inbox rows are retained. |
| 9. Lobby volume | Use `GET /api/lobby/tables?occupiedOnly=true&limit=100` for a live list. Add `hasSeats=true` for available seats. Filtering precedes pagination. The default also hides idle empty tables after ten minutes unless reserved or queued. A direct ID still works. No table data is deleted by this display rule. |

## Operator review

1. Sign into the separate staff console as an administrator. Enroll and verify an authenticator in Security. Every active administrator needs confirmed MFA. Open **Launch Review**, refresh and verify the environment, Worker digest, policy revision and release run against GitHub Actions.
2. Check Operations, Costs, Cases and Launch Controls. The review blocks a ready decision for missing release proof, unconfirmed admin MFA, missing or failed wallet or game checks, recovery evidence older than 36 hours, telemetry snapshots older than 90 minutes, restricted registration, active maintenance, a financial freeze or exhausted admission limits. Future maintenance, restricted features, unresolved cases and operating alerts require attention. Investigate spikes against normal traffic and the configured budget.
3. Verify the web release on staging with real browsers, including mobile reconnect, login, play, payouts and account recovery. Confirm published terms, privacy and responsible play guidance with the appropriate owner. Identify the support and moderation shift, incident lead, escalation channel, recovery point and known-good Worker versions. Review forecast costs and expected concurrency. Record a hold with the reason if any item remains uncertain.
4. Refresh before recording ready. Complete the five confirmations and enter a reason without personal data or secrets. A new release proof, build, policy revision, new warning or 24 elapsed hours requires a fresh review. Live blockers override an approval. A hold persists until another decision is recorded. Download evidence exports aggregate current checks and hashes. Reasons and decision history stay in the console.
5. After operator authorization, expand in measured cohorts using [Launch Controls](phase-7a.md). Check registration, reconnects, seat waits, wallet discrepancies, error rates, incident reports and cost forecasts at each step. Review again after policy changes. Pause expansion for payment discrepancies, stuck tables, breached recovery windows, privacy incidents or unexplained error spikes. Record a hold, contain the affected feature and follow [recovery and rollback](phase-6f.md). A hold alone does not stop traffic.

The console uses administrator-only GET and POST `/api/admin/launch-review`. GET returns current checks and the ten latest decisions. POST echoes `version`, `policyRevision`, `proof`, `previous` and `warnings` from GET with `decision` (hold or ready), a 3–300 character `reason` and boolean `checklist` fields `frontend`, `compliance`, `support`, `rollback` and `alerts`. A 409 requires refreshing the review. A decision and its staff audit record commit together. This API is excluded from player OpenAPI.

## Deployment evidence

Migration 0026 adds two append-only records of release proofs and reviews in each environment. Retain both tables during rollback. The pipeline rehearses recovery and funded play across the staging upgrade, exercises the console and player APIs, and runs 12 rounds at each of 10 and 25 funded tables. Mixed traffic ramps through 100 to 200 authenticated sockets including spectators. These are test loads, not a certified production ceiling.

Only after staging passes and artifact hashes are rechecked does the job save its proof on staging and begin the production migration and guarded upgrade. After production health, browser access boundaries and preservation checks pass, it records the same proof on production. Keep the GitHub run for the timing and full test results. The scheduled read-only monitor checks public status, CORS, player authentication and staff isolation without moving chips.
