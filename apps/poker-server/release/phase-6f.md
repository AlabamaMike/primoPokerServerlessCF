# Phase 6F · Production readiness

## Release decision

Use the CI/CD Pipeline on main. Promotion requires the tested artifact, a current main commit, independent storage bindings, a successful recovery rehearsal, staff and player checks, a funded game across the staging upgrade, and the full browser and load suites. Keep the original tested digest when retrying a failed deployment. Stop on a failed gate and investigate the first failure.

| Check | Acceptance criterion |
| --- | --- |
| Dependency and build checks | Audit the pinned release runtime dependencies at high severity, compile, run unit and integration tests, compare Worker hashes and verify deployment versions. |
| Scratch D1 | Verify a fresh database by name and ID. Restore a modified player, deleted membership and changed billing row. Check relationships and remove the verified scratch database. |
| Staging Durable Objects | Restore a synthetic funded seat and receipt in one wallet object. Restore a hand, participation record and hand watermark in another directory object. Replay settlement exactly once. Clean up both. |
| Live operations | Require a snapshot within 90 minutes and complete D1, wallet and directory recovery references within 36 hours. Block promotion on critical reconciliation or game alerts. Snapshot coverage is distinct from a full historical audit. |
| Gameplay | Verify an upgrade with seats funded, reconnect, active hand completion, subsequent play, history and progression. Exercise cash and tournament payouts, including uncalled bets. |
| Capacity | Run 12 rounds at both 10 and 25 funded tables and a mixed test that ramps from 100 to 200 sockets in Phase 7F. Require all expected samples, balanced wallets, no pending chips, complete logout and no unplanned closes on the funded runs. |
| Production | Verify live deployment identities and hashes, console isolation and read-only service health. Recheck foreign keys and every pre-release player ID, staff ID and role with expiry, and club ID. New signups may continue. |

The initial latency budgets for the funded tests are one second for p95 fold-to-payout and two seconds each for p95 join, leave and reconnect. They allow headroom over the Phase 6E runs. These are release checks on short synthetic traffic. Reassess them from real traffic before advertising a service objective.

## Operator checks

Sign into the separate staff console as an administrator. Open **Operations → Live readiness checks** for wallet reconciliation, table and tournament progress and recovery freshness. Review individual alerts, timestamped recovery checks and the Ledger tab. When a discrepancy appears, hold promotion. Investigate pending operations older than five minutes, missing holds, anomalous transactions or stalled tournaments before resuming. The hourly production probe checks service health and browser protections. The recovery job checks the latest operations snapshot. Confirm failed-workflow notification delivery separately with the on-call operator.

## Recovery rehearsal

The release runner uses the D1 management credential to create a throwaway database from selected migration definitions. No customer records or production backups enter that database. To repeat this step independently use `node restore-drill.cjs` in a trusted release shell with the account ID and D1 token configured as described in [Phase 4C](phase-4c.md). If cleanup fails, match both generated name and ID to the create event before any removal.

The staging admin suite invokes `POST /api/admin/operations/rehearsal` with an empty JSON object from the staff origin. It requires an administrator, rejects parameters and is unavailable in production. Each run generates distinct object names internally. Before any rehearsal operation each object verifies staging and its own immutable ID. Operators cannot choose a target or supply a recovery point. Only timings and audit outcomes reach the console. The deliberate object restarts can appear as aborted staging invocations. A restart is successful only after the original data has been read back and the settlement replay checked. Never ignore an unexpected production abort.

The staging wallet starts with 10,000 chips, reserves 500, records its bookmark, settles for 625 and checks 10,125 available. After recovery it must show 9,500 available, preserve the original hold through a duplicate reservation and reach exactly 10,125 after two identical settlement calls. The directory separately verifies that deleting the hand and advancing the watermark took effect before recovery. These tests exercise real Cloudflare restoration with small synthetic stores. Timings are observations, not full-site recovery guarantees.

## Incident response

1. **Contain.** Stop further releases. Record the UTC incident time, active versions, deployment split and last good checks. For suspected data loss, coordinate suspension of new play and financial writes, including active connections and scheduled work, before recovery. Preserve journals and restore references privately.
2. **Code regression.** Revert only the affected Workers to verified compatible versions. For wallet layout 2 the oldest compatible release is `5459e2724104`. The automated rollback checks versions and digests, then reverses acknowledged changes. Stop on concurrent deployment or unexpected state. Retain data and migrations.
3. **Storage incident.** Identify every affected store. D1, wallet, directory, active game objects, sessions and signing or encryption keys have separate recovery requirements. Obtain explicit operator approval for live rewinds. Validate the recovery plan against isolated data first. Never discard the incremental wallet header or replay pending transfers with new receipt IDs. Treat historical partial coverage as an investigation item.
4. **Reconcile.** Confirm identity sets, foreign keys and staff rights, revoke stale sessions, match holdings to funded seats and pending journals, and verify receipts, tournament progression and history watermarks. Check gross chips equal available plus held. Repeat the read-only monitor and inspect the admin dashboard. Resume in stages after the operator records acceptance.

## Security review

The staff service remains separate from the player surface. Tests cover origin, role and session checks, staff cookie flags, browser isolation, cache policy and denial of public admin routes. Staff HTML disallows framing and unnecessary device permissions. Both staff API and player data responses carry no-store and no-referrer controls. Queue errors omit payloads.

The player API checks both declared and received sizes against 1 MiB. JSON input is bounded to 64 levels and 4,096 containers and separators before validation. Multipart uploads still use the byte ceiling. The release pins Zod 4.6.7 and uses its version 3 compatibility interface for schema introspection. Keep independent input limits even when package audit passes. This review covers the deployed backend, release dependencies and the staffed recovery workflow. It is not an external security certification or an off-site backup.
