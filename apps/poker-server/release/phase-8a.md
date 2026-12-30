# Phase 8A — Launch operations and automated safeguards

[Phase 8 roadmap](../../../PHASE_8_ROADMAP.md) · [Staff access](staff.md) · [Launch Review](phase-7f.md) · [Incident response](phase-6f.md)

This first increment adds a read-only **Live Health** tab to the administrator console. Open it while monitoring a rollout. Use **Operations** to investigate, **Costs** to adjust spending thresholds and **Launch Controls** for admission policy. These pages share existing sources. The new tab never moves chips, edits access, freezes play, rolls back code or sends email.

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

## Operational rollout

1. Run the release tests against local Workers storage. Verify build comparison boundaries, UTC rollover, suppressed notifications and absent wallet evidence.
2. On staging, exercise staff access and the Chromium tab, verify the download and refresh, and check the hourly snapshot. Inspect the previous release proof and compare counts against Launch Controls. A new build may have insufficient eligible traffic.
3. The existing [health workflow](phase-4c.md) groups build and admission warnings under service, spending under budget and unavailable supplementary data under telemetry. Keep the independent heartbeat check active. Staff email and automatic wallet containment remain separate follow-up work.
4. After staging passes, follow the existing promotion and rollback procedure. This increment requires no new D1 migration, bindings, secrets or public API changes. Retain snapshot history on rollback.
