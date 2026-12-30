# Phase 6A | Game integrity and staff investigations

## Reviewing an alert

1. Sign into the dedicated [staff console](https://primo-poker-admin.alabamamike.workers.dev/) and select **Integrity**. Check the last scan time and the number of sampled and incomplete hands. An alert is a request for human review. The score is a priority out of 100 and does not estimate the probability of cheating.
2. Search by player UUID to see the player and related matches. Open a player to see the points, reason, opponent where applicable, game context and up to four examples per signal. The view keeps the newest group per signal. Use **Scan usage and pair history** to inspect the older cash pair report. Co-play alone adds zero points.
3. Choose **Replay**. Step through the blinds, street, board, additions to the pot and decision times. **Settlement** shows final player totals, uncalled returns and cards that were shown. A missing timing value is unknown. Forced actions are marked. The replay uses recorded decisions and never reconstructs unshown cards. The Hands tab also supports lookup by hand, table or player UUID.
4. Check game context, blind changes, seat order, disconnections, player reports and contrary evidence. Repetition is common in home games. Fast-fold shortcuts, latency and accessibility tools can produce regular timings.
5. Use **Open private investigation** to retain references and notes in Cases. Include evidence for and against the concern. Additional hand IDs can be pasted into notes. Reviewers decide whether to investigate further or close the case. The scanner has no moderation, wallet, progression or prize controls.

## Scoring defaults

| Signal | Points | Evidence needed |
| --- | ---: | --- |
| Large folds | 65 | Three heads-up hands in which the same player voluntarily folded after losing at least 10 big blinds to the same opponent. Scores the folding player and links the recipient. |
| Coordinated raises | 60 | Three multi-player hands with the same opener and sole winner. On one street the opener raises, a third player calls or raises, the winner re-raises and the opener folds. Scores both roles. This does not assign multi-way losses to a recipient. |
| Regular timing | 40 | First timed manual decision per hand, across at least two types of decision. At least 20 decisions and at least 90% of up to 50 recent samples fall within one 40 ms interval. This is a server-observed duration including network delay. |
| Rapid folds | 35 | At least 20 heads-up cash hands and at least 90% of the pair's cash hands in that scope end within four seconds with just one manual preflop fold. This checks for possible XP farming. |

Each signal family contributes once per player, capped at 100. The priority alert threshold is 60. Timing considers different opponents within each game scope. See [Phase 8B](phase-8b.md) for additional signals and dispute review. Pair rules separate cash, club cash, tournaments and individual league seasons. Club and league identifiers are visible only to authorized reviewers in this report. Legacy hands without timings remain eligible for betting analysis. Truncated records are excluded. No automatic sanctions or player notifications occur.

## Access and configuration

The endpoints below are relative to the separate staff origin. All access requires a staff session. Use the console for writes. Player sessions have no access. Admins, moderators and auditors may read reports. Only admins may rescan or change thresholds. Auditors cannot open cases. Finance has no access to signals or private timings.

- `GET /api/admin/integrity/review` returns the current snapshot, rules, counters, estimates and ranked findings. It accepts `id`, `limit` and `offset`. The first read initializes an absent report.
- `POST /api/admin/integrity/scan` refreshes the snapshot immediately. It does not add points on top of a previous scan.
- `POST /api/admin/integrity/policy` accepts the full `rules`, the current integer `revision` and a reason of 3–500 characters. Changes recompute the snapshot. A 409 means another operator made a change. Refresh and review before retrying.
- Rules accept whole numbers. The ranges are 5–200 for `minimumLossBB`, 2–30 for `repeatedFolds` and `coordinatedHands`, 12–50 for `timingHands`, 5–100 for `timingSpreadMs`, 12–100 for `farmingHands` and 20–100 for `alertScore`.
- `GET /api/admin/hands?id=<game UUID>` loads a retained hand for replay. Player history excludes decision times. Session reads and policy changes use the existing staff audit log.
- The original `GET /api/admin/integrity` cash pair list remains available. The calibration endpoint is limited to administrators in staging and local test environments. Its fixed fixtures have no access to live game storage.

## Scope and operations

The existing ten-minute Cloudflare trigger checks for new or expired hands. Each active scan evaluates up to the newest 3,000 recorded hands in seven days and retains up to 300 ranked players. A limit notice means older hands or lower-ranked matches may be missing. No new snapshot is written while the source is unchanged. A missed scan can be recovered with **Scan now**. The next scan replaces transient findings. Saved investigations follow existing case retention and hand replay uses the existing 90-day hand history.

The lobby stores one snapshot and its policy in Durable Object SQLite. No D1 migration or player API change is required. Rollback can retain the additive table and optional timing fields. To roll back to a version unaware of timing privacy, keep the player history redaction in place.

The usage panel estimates the scan's Durable Object request and SQL row charges per 1,000 newly sampled hands at the repository's standard paid list rates. It includes rescanned rows, one request and one snapshot write, with no allowance deduction. If there are no new hands the ratio is unavailable. Idle checks, runtime, storage, admin browsing and account-level adjustments are outside this estimate. Check Costs for overall platform usage and reconciled bills. No player IDs or cards go into cost counters.

Staging validation includes three-player coordinated betting, directed heads-up losses, a league game, privacy, permissions, stale settings, wallet conservation and Chromium replay. The separate synthetic calibration uses 1,000 control hands across 40 seats plus timing and farming patterns. Its false-positive count is a regression check. Track reviewed real cases before tuning thresholds.
