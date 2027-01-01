# Phase 8F | Staging capacity and per-player costs

## What a passing run means

The previous verified envelope was 200 authenticated connections and 25 simultaneous two-player tables in separate tests. The 8F targets are 1,000 connections and 200 funded tables for 24 continuous hours. Verify the main workflow's **Verify continuous coverage** job and its summary before quoting a new limit. A passing benchmark neither changes Launch Controls nor authorizes a public launch.

The test uses synthetic player accounts on the staging origin only. Each load client progresses through 100, 200, 500 and 1,050 sockets across 20, 40, 100 and 200 public heads-up tables. The first player at each table holds 150 play chips throughout the measurement. The synchronized opening deal requires 400 funded seats and 650 spectators across 200 live hands before any scripted action. One player then stands after each fold. Between rounds there are 200 funded seats and 850 spectators. Every 15 minutes the second seat funds again, the client checks stacks and the acting player folds. This measures sustained connections and wallet holds with periodic deals. It does not establish a maximum hands-per-second rate or 24 hours of nonstop betting.

Each hand must return the uncalled chip and pay the two-chip contested pot to the big blind. Both clients' balances must reconcile individually with their results and sum to 20,000 with zero pending at teardown. The client checks every scripted game ID against the socket settlement journal. It renews tokens, replaces connections before closing the originals and verifies a private resync. A raw `ping` uses the hibernation auto-response every 25 seconds. All accounts must sign out. Any abort attempts to release funded seats and close sessions. After a hard runner stop, confirm the disconnect grace has elapsed and check the wallet and hold counts in staging Live Health.

## Reading the evidence

The main workflow first runs the existing migration, recovery, admin, browser, gameplay, 10- and 25-table and mixed 200-socket checks. For the first 8F rollout, production remains on the prior release while five load clients each run for 310 minutes. Four independent five-socket probes run for 288 minutes each and trigger the next window. Each replacement starts before its predecessor ends. Overlap can briefly double the load. Probe coverage never fills a gap between load clients. The proof requires at least 24 hours of continuous load by UTC start and end times, with no duplicate windows. All nine clients must pass.

Download the `endurance-load-*` and `endurance-probe-*` artifacts for per-client samples. Each includes runner country, Cloudflare edge codes, phase counts, bytes, p50, p95, p99 and maxima. Compare clients and tiers separately. The full and compact measurements use the same sockets. The earlier 8A full-sync p95 varied from 602 to 9,058 ms between clients.

| Series | Measurement |
| --- | --- |
| `full` | Legacy full reply with both `tableState` and `syncResult.snapshot` |
| `compactFull` | Full snapshot with the duplicate copy omitted |
| `unchanged` | Known version acknowledged on the same socket |
| `queueMs`, `loadMs`, `sessionMs` | Staging-only timing from the handler through the concurrency gate, state and timers, then the session check. Worker time can be frozen between I/O operations. These are elapsed time hints, not CPU measurements. |
| `join`, `leave`, `payout`, `reconnect` | Client round trips, including a private state read for reconnects |

For player clients, use `request_state_sync` with `compact: true`. Supply `knownVersion` only after applying that socket's snapshot. The server still checks identity, restrictions, seat membership and timeouts. Tagged socket lookup avoids decoding every spectator attachment during ordinary seat recovery. Existing sockets without tags retain a fallback. No API changes are required.

## Stop conditions and cost limits

- The [first attempt](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/53043493225/job/164264796243) reached 1,000 sockets, 400 funded players and 600 spectators at 200 simultaneous deals. A US client through CMH and ORD measured full-sync p95 of 110 ms for the final 500 samples, compact full 111 ms, unchanged 106 ms and payout 233 ms for 200 hands. One abnormal close (1006) stopped the run. That time counts for zero hours of continuous coverage.
- The [second attempt](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/53051208998/job/164284227829) checked 2,600 hands and recovered 28 abnormal disconnects. One unexpected 1000 stopped the run. No close reason was recorded. The old Worker replied 1000 even on its socket error path. The revised Worker acknowledges a peer close with its original code and identifies local socket errors separately. Neither attempt counts toward the current proof.
- Track every unexpected close. Each load now includes 50 extra spectators. Subtract **every** loss from the 1,050 sessions, even if it was already repaired. Abort below 1,000. Only a missing close frame (1006) or the explicit Worker signal (4011 with reason `Table transport error`) can recover. An unplanned normal close (1000) still fails the test. Logs use fixed reason categories, socket age, seat status and last heartbeat age. Require identity, private state and seat membership within three seconds of each such loss. A second loss on the same session during recovery, any other code, an interrupted action or failed recovery stops promotion. Each independent five-session probe permits one verified recovery. A passing run reports losses and recoveries separately from planned replacements.
- Fail on any private-card leak, lost hand, duplicate payout, missing session cleanup, wallet discrepancy, version drift, missing phase or client stall over 90 seconds. The initial two-seat barrier requires at least 15 seconds left on every action clock.
- Stop when p95 exceeds 2,500 ms for full or compact full, 1,500 ms for unchanged or payout, or 3,000 ms for reconnect. Existing launch tests have their own tighter thresholds.
- Reserve at most **$50 modeled incremental USD** across the nine clients. Each load has $9.60 and each probe $0.50. Charge the full 345-minute job timeout at 128 MB per table and $12.50 per million GB-seconds, plus $0.00004 per HTTP operation, handshake or scripted frame for downstream work and $0.00000001 per auto-response ping. The model ignores free allowances and reserves duration even while hibernating. It covers the endurance exercise alone. Actual Cloudflare charges, other workloads, GitHub usage and cleanup can differ. Compare the estimates with [daily provider reconciliation](phase-4b.md).
- Cancel the entire Actions run to stop the test. Clients check peer job status every two minutes. A failed window cannot be patched with disjoint samples. Start a fresh full run if coverage breaks. Do not manually promote from a partial artifact.

Promotion verifies the tested bundle, current main commit, staging and production deployment identities, all window reports and the staging suite again. Production upgrade uses the normal rollback guard, recovery checks, identity preservation and read-only health probes. The first successful production proof records the 8F baseline. Subsequent releases retain the standard staging gates without automatically repeating the day-long benchmark.

## Hosting contribution

In the dedicated administrator console select **Costs** and the UTC month. The `costs.playerEconomics` object in `GET /api/admin/operations` uses distinct players dealt a hand during that month. Months beyond the retained activity window have no denominator. Zero or unavailable counts produce null unit figures.

Use **Budget, invoice and rate settings** to enter net poker revenue after refunds for that month only. Leave it blank when attribution is unknown. Zero is a measured value and negative months are allowed. Chips, tickets and points never count as revenue. Attributable hosting cost uses the assigned invoice share when present and otherwise the allocated estimate with its coverage limitations. Contribution is net revenue less hosting only. It excludes payroll and other non-hosting expenses. The margin is meaningful only for positive revenue. Neither invoice share nor revenue carries forward.
