# Phase 4B — Production monitoring, reliability and Cloudflare costs

Scope following [staff console isolation](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/209). Cost profiling is a release requirement alongside system health, live platform metrics, play-chip reconciliation, historical reports, alerting, load tests and recovery drills. See [#14](https://github.com/AlabamaMike/primoPokerServerlessCF/issues/14), [#16](https://github.com/AlabamaMike/primoPokerServerlessCF/issues/16) and [#29](https://github.com/AlabamaMike/primoPokerServerlessCF/issues/29).

## Decisions the dashboard must support

- Which workloads account for the most usage, and which grew since the last release?
- How much does another 1,000 cash hands, occupied player-hour, active table-hour or completed tournament cost? Break tournaments down by entrant count.
- Which resources run while tables are empty or idle? Separate staging tests, staff operations, scheduled jobs and player traffic.
- What is the projected monthly bill at current traffic and under higher concurrency? Show the first allowance or pricing tier crossed and flag low-confidence forecasts.

## Measurement plan

Use Cloudflare usage analytics for metered totals and application counters for workload attribution. Record what each source actually exposes, its reporting interval, delay and sampling. Show missing data as unavailable. Separate environments, Worker, release, resource class, normalized operation and game format. Keep dimensions bounded.

| Resource | Measure | Investigate |
| --- | --- | --- |
| Player and console Workers | Requests, CPU milliseconds, errors and latency distribution | Lobby polling, wallet refreshes, staff refreshes and expensive routes |
| Durable Objects | Requests, billed duration in GB-seconds, storage by backend, alarm executions, socket messages and connected time | Active versus idle tables, unnecessary wakeups, snapshot writes, wallet and lobby traffic |
| D1 | Rows read and written, storage, query count and elapsed time by named operation | Per-message restriction checks, session validation, search and history scans |
| KV, R2 and Queues | Operation types, stored bytes where applicable, retries and message size bands | Session churn, archive reads and writes, repeated deliveries and scheduled work |
| Telemetry | Analytics Engine writes and queries, log ingestion, retained data and dashboard queries | Cost and CPU overhead introduced by monitoring itself |

Count completed hands, occupied seat time and completed events once even across retries. Use distinct measures for connected spectators, active players and multiple sockets. Do not treat elapsed request time as CPU time, all open socket time as billed duration, or raw messages as billable requests.

## Cost model and reporting

1. Capture a seven-day production baseline after instrumentation passes staging. Include a tournament window or flag the gap. Retain daily trends and release markers.
2. Version actual plan rates, effective dates, included usage and shared account allowances. Apply allowances once at account level. Split fixed fees, variable usage and unattributed shared charges. Expose both marginal and fully allocated estimates with their allocation assumptions.
3. Reconcile resource totals to Cloudflare usage and compare closed-period estimates to available billing records. Show variance, missing sources and the last successful refresh. Keep estimates distinct from invoiced amounts. If billing access is unavailable, support manual rate and invoice inputs.
4. Add an admin-only Costs view and aggregate CSV export on the staff origin. Show monthly spend estimates, budget pace, usage by workload, unit costs and before/after comparisons. Allow configurable budget, anomaly and telemetry outage alerts. Keep play-chip totals separate from hosting spend.

## Cost controls and rollout

- Give staging its own Analytics Engine dataset before enabling collection. Production already binds ANALYTICS. Verify isolation and use separate fixtures or staging resources for any missing services. Never send synthetic load to production.
- Prefer provider counters and aggregated events. Sample detailed timings with recorded sampling weights. Avoid a database write per action. Bound cardinality, retention and query frequency. Telemetry failures must never interrupt play or settlement.
- Keep Cloudflare read credentials in a restricted collector. Exclude credentials, account identifiers, raw URLs, SQL values, chat and cards from cost telemetry. Expose no cost data via the player API.
- In staging, compare identical idle, heads-up, full-ring, spectator, reconnect and multi-table tournament scenarios with telemetry off and on. Report telemetry overhead and the three largest measured cost drivers.
- Benchmark at least one targeted optimization against the same workload. Start with restriction-check reads, table wakeups and polling as hypotheses. Require measured unit usage or cost improvement with no loss of moderation enforcement, chip conservation, privacy, reconnect behavior or agreed latency targets. Revert regressions.
- Run the full staging suite and a rollback drill before promotion. Confirm savings against comparable production traffic after rollout. Set a savings target from the baseline and report when lower usage stays within an included allowance and produces no immediate bill reduction.

## Deployment and operations runbook

The server and console each send execution traces to the matching private Tail Worker. The observer exposes no HTTP handler or public route. It extracts only normalized workload names, release, time bucket, status, CPU and elapsed counters. It ignores request bodies, logs, exception text and customer identities. Successes are randomly sampled at 1 in 16 in production and 1 in 4 in staging. Failures have weight one. Success estimates use inverse probability weights. Client cancellations are tracked separately. D1 receives grouped upserts per sampled batch and Analytics Engine receives bounded points in separate datasets. The profile includes the sample count, wall time over 500 ms, peak latency and number of database upserts. Traces can be delayed, dropped or sampled by the platform. Do not treat trace totals as invoices.

The backend runs a snapshot at minute 7 each hour. Retention for hourly telemetry is 93 days. Daily aggregate provider totals and rate history persist independently. Room and wallet collection failures are flagged. Monitor the scheduled GitHub health check independently of the dashboard. No external notification destination is configured.

### Provider collection

The daily GitHub workflow uses the production environment at 03:35 UTC. It imports the previous UTC day into staging first, then production. It needs CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ANALYTICS_API_TOKEN with account analytics and Worker settings read access (and Queues read for queue mapping), and CLOUDFLARE_D1_API_TOKEN with access to the two bound databases. Keep credentials outside the game and console Workers. Missing credentials fail the affected step. Billing runs independently of usage collection. Tail sampling, local accounting, alerts and snapshots continue. With credentials loaded in a trusted shell, run `node collector.cjs stage YYYY-MM-DD` then `node collector.cjs production YYYY-MM-DD`. Reimports replace the same day's totals. Avoid overlapping days or adding staging estimates to production estimates as both use account allowances.

The billing step alone also receives CLOUDFLARE_BILLING_API_TOKEN with account Billing Read permission. It retrieves the paginated Cloudflare account billing history. Migration 0014 stores a single summary for the current and previous twelve UTC months. Reconcile on demand from the main branch using the Reconcile Cloudflare usage workflow. For staging only, use `node billing.cjs stage` in a trusted environment. The production command verifies a staging readback before writing the same summary to production. A failed fetch leaves the previous snapshot in place. Check the workflow if the dashboard flags an absent or over 36-hour-old sync.

Only issued invoice records with status closed, settled, paid, open, unpaid or past_due contribute to totals. The collector deduplicates by invoice ID in memory, sums signed amounts in currency minor units and groups by invoice timestamp, currency and status. Other events including payment and void records are counted separately and excluded from invoice sums. No invoice identifiers, descriptions, payment details or provider links are retained. Reported remaining amounts come from Cloudflare's amount_to_pay. No payment actions are supported.

Provider data uses Cloudflare GraphQL adaptive groups. Aggregate requests and CPU, D1 rows, Durable Object duration and storage, KV actions, queue billable operations, standard R2 classes, Analytics Engine events and daily storage high-water marks where available. Worker CPU microseconds are converted to milliseconds. Durable Object duration uses the provider GB-second metric. Incoming socket messages contribute one twentieth of a request. A limited number of named D1 query patterns are aggregated by Cloudflare. Overlapping query groups do not add extra charges. Missing sources, including unavailable log and query billing metrics, remain unpriced. Use an invoice to reconcile provider sampling, rounding, minimums, billing-cycle boundaries and plan-specific terms.

Marginal spend equals modeled account usage cost minus cost without poker. Allocated spend divides each shared overage proportionally by usage and adds the configured fixed fee. Scenarios scale measured traffic with average occupied seats, keeping storage and competing workloads constant. Partial days, idle intervals, missing tournament windows and small samples reduce confidence. Unit costs divide the same blended total by alternative denominators. Never add them together.

### Verification and recovery

Run `npm test` and `node staging.cjs stage --profile`. Run `node load-staging.cjs` for 120 read-only checks with up to 24 simultaneous requests. This is a bounded smoke test. No capacity claim is made for the modeled 10,000-player scenario. The old and new staging releases passed the multiplayer suite. A local SQLite comparison over 100 stable full-ring presence refreshes reduced repeated presence row changes from 1,800 to zero, retaining all nine players. An additional room index and one daily aggregate upsert per completed hand also have costs. Verify net change using matched traffic.

After seven complete UTC days compare per-hand normalized counters and cost estimates against a comparable window with a tournament. Flag low activity and missing sources. Target at least a 90% reduction in repeat presence mutations with unchanged membership, and prioritize the three largest observed CPU groups for further experiments. No bill reduction is assumed inside an allowance.

Before recovery, record Worker version IDs and check current traffic. Test in staging first. Restore the previous console and server versions using Workers Deployments. Check the served version on the health endpoint, the console sign-in, and public admin-route denial. If disabling the feature, remove just its hourly trigger after rollback. Stop the observer only after both producers are detached. Retain additive D1 migrations 0013 and 0014 and historical data. Do not rewind wallets or player data for a Worker rollback. Check D1 foreign keys, account counts, ledger totals and live health before resuming promotion.
