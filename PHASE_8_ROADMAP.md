# Phase 8 backend roadmap — Public launch and growth

[Phase 7](PHASE_7_ROADMAP.md) delivered launch preparation. Phase 8 focuses on safe operations, fair play, player growth and sustainable hosting costs. **8A through 8E.1 are live. 8F is in verification.** The public rollout decision remains with the operator.

| Phase | Milestone | Priority | Status |
| --- | --- | --- | --- |
| [8A](#8a) | Launch operations and automated safeguards | High | Complete |
| [8B](#8b) | Game fairness and anti-cheating | High | Complete |
| [8C](#8c) | Player acquisition and referrals | High | Complete |
| [8D](#8d) | Social gaming and community | Medium | Complete |
| [8E](#8e) | Virtual economy and monetization | Medium | Complete |
| [8E.1](#8e1) | Frontend integration stabilization | High | Complete |
| [8F](#8f) | High-concurrency scaling and cost optimization | High | In verification |

## Delivery and launch decisions

- Keep administrator access separate from player identities. Confirm administrator MFA and complete [Launch Review](apps/poker-server/release/phase-7f.md) with the frontend team before public rollout.
- Test each backend change on isolated data and staging before upgrading production. Verify live health, preservation of player identities, staff roles and clubs, and wallet reconciliation. Link the guide, pull request and release evidence here when each milestone ships.
- Preserve play-money accounting, private hand data and competitive fairness throughout. Use [the recovery runbook](apps/poker-server/release/phase-6f.md) for incidents. Never treat a deployment as launch approval.

## 8A

### Launch operations and automated safeguards

**Released** — Worker `1901ab7987f0` passed staging before production on 2026-12-31 UTC. [PR #238](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/238) · [Administrator guide](apps/poker-server/release/phase-8a.md) · [Release evidence](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52972491305)

Migration `0029_staff_delivery.sql` added opt-in staff contacts and a delivery queue. An isolated mail sink verified ownership, retries, daily deduplication, incident suppression and recovery. A disposable staging wallet rejected new funding, allowed refunds and settlement, and required a healthy recheck and audited administrator release. Live Health passed Chromium checks. Both admission races honored the last available slot. Production retained 592 player IDs, 14 clubs and the staff account. Administrator MFA and verification of a dedicated staff mailbox remain operator tasks.

Build on [Operations and recovery](apps/poker-server/release/phase-4c.md), [Launch Controls](apps/poker-server/release/phase-7a.md) and the [Cloudflare cost reports](apps/poker-server/release/phase-4b.md).

| Work | Acceptance criteria |
| --- | --- |
| Live operational health | An administrator can monitor games, player activity, wallet check freshness and incidents. Missing or stale evidence is visible. |
| Incident detection and email | Detect actionable incidents, limit repeated notifications and report recovery. Use verified staff recipients and test delivery failures without contacting players. |
| Registration and concurrency safeguards | Show headroom against configured limits and warn before saturation. Verify concurrent requests respect caps and existing players can settle and leave. |
| Wallet containment | A confirmed reconciliation failure stops new exposure while preserving settlement, refunds and recovery. Simulate mismatches, stale data, repeat triggers and audited operator release on staging. |
| Release regression detection | Compare similar workloads with the preceding verified build. Show sample coverage and detect increased errors and slow requests. Exercise low-volume and rollback cases. |
| Cloudflare spending | Show forecast against the configured budget, distinguish estimates from invoices and flag approaching or exceeded limits. |
| Daily administrator summary | Summarize the previous UTC day, incident history, peaks, usage and data gaps. Verify one delivery per intended recipient per day, including retries. |

## 8B

### Game fairness and anti-cheating

**Released** — Worker `a91efeca5039` passed staging before production on 2026-12-31 UTC. [PR #239](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/239) · [Verification and staff procedure](apps/poker-server/release/phase-8b.md) · [Release evidence](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52871489523)

The independent verifier checks visible cards against a saved live commitment and recomputes settlement. Six injected patterns were detected with zero flags across 1,000 simulated control hands. Staff reviewed and resolved a test dispute in staging. Both 10- and 25-table runs reconciled hand history, wallets and rewards, and the 200-socket test passed. Production retained 592 player identities, 14 clubs and one staff account. The public launch decision remains separate.

Modernize shuffling and provide independent hand fairness verification that protects undealt and private cards. Expand collusion, chip-dumping, bot and multi-account detection. Give administrators risk scores, evidence and dispute investigation tools.

**Acceptance** — validate deck and payout invariants across supported variants, measure false positives against controlled play and demonstrate a reviewed dispute from report through resolution. Keep enforcement decisions accountable to staff.

## 8C

### Player acquisition and referrals

**Released** — Worker `4fe740ed7e13` passed staging before production on 2026-12-31 UTC. [PR #240](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/240) · [Player integration and staff guide](apps/poker-server/release/phase-8c.md) · [Release evidence](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52884068100/attempts/3)

The qualifying staging run reconciled two 120-chip welcome awards and a 30-chip referral bonus, including concurrent claims and a lost acknowledgement. The 10- and 25-table tests reconciled 420 hands, and the 200-socket test had no unexpected disconnects. Production retained all 592 player identities, 14 clubs and one staff account. No campaign was created in production. Personal links support attribution immediately. An administrator must configure an offer before players can earn promotional chips.

Provide personal links and referral codes, abuse-resistant referral rewards, promotional campaigns, new-player onboarding rewards and acquisition and conversion analytics.

**Acceptance** — verify attribution, prevent self-referral and duplicate awards, reconcile promotional credits with the ledger and report conversion by cohort without exposing player identities.

## 8D

### Social gaming and community

**Released** — Worker `7b601cd2b024` passed staging before production on 2026-12-31 UTC. [PR #241](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/241) · [Community game integration guide](apps/poker-server/release/phase-8d.md) · [Release evidence](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52934212871)

Staging verified revoked invitations and blocks, private spectator reconnects, daylight-saving transitions, individual schedule changes, independent club approval, balanced seats, refunds and a 40-chip inter-club payout. Load tests reconciled 420 scripted hands and passed at 200 authenticated sockets. Production retained 592 player IDs, 14 clubs and one staff account. No test games or groups were created in production.

Add private home games, recurring poker nights, friend groups, group invitations, club competitions, inter-club tournaments and enhanced spectator experiences.

**Acceptance** — test invitation revocation, blocks, time zones, rescheduling, cross-club permissions, spectator privacy, payouts and reconnects.

## 8E

### Virtual economy and monetization

**Released** — Worker `a7df43d41f70` passed staging before production on 2026-12-31 UTC. [PR #242](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/242) · [Integration and controls](apps/poker-server/release/phase-8e.md) · [Release evidence](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52950095617)

Staging reconciled concurrent reward claims, grants, refunds, expiration, ticket holds, cancellations and settlement. An independently verified tournament hand between a premium player and a ticket holder paid the full 200-chip prize pool. Load tests reconciled 420 scripted hands and passed at 200 authenticated sockets. Production retained all 592 player IDs, 14 clubs and the staff account.

**Commercial gate** — Point redemption and new ticket use remain paused until an administrator records a terms review. Membership confers cosmetic benefits only. Checkout is disabled and the service accepts no real money.

Plan a cosmetic marketplace, premium memberships, tournament tickets, promotional currency and rewards, plus revenue and virtual economy reporting. Keep purchases independent of competitive advantages. Preserve the play-money model.

**Acceptance** — reconcile grants, spends, refunds and expirations under retries. Verify paid status cannot change cards, odds, ranking rules or competitive decisions. Review commercial terms before enabling purchases.

## 8E.1

### Frontend integration stabilization

**Released** — [PR #243](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/243) shipped Worker `be53aade199b` after [staging acceptance](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/53003177947). [PR #244](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/244) clarified signup precedence and statistics without changing the Worker.

[Integration guide](apps/poker-server/release/phase-8e1.md) · Verify community eviction, viewer denials, signup field errors, reward claims and ticket refusals. Preserve match receipts across cash-outs, report live seat deadlines separately and distinguish membership from password protection.

**Acceptance** — Exercise both timely and missed arrivals, wallet conservation, pause and replay behavior, and REST and socket responses before advancing to 8F.

## 8F

### High-concurrency scaling and cost optimization

**In verification** — [Measurement and release guide](apps/poker-server/release/phase-8f.md). The 24-hour proof, staging checks and production health checks must pass before marking this phase complete. Admission limits stay unchanged.

**Follow-up from 8A** — Profile full-state synchronization latency before increasing capacity. The staged 200-socket run conserved chips and closed cleanly, but full sync p95 reached 9,058 ms across 300 requests. Compact sync p95 was 641 ms. A repeat from a separate client on the same staging build measured 602 ms full and 584 ms compact, with no unplanned disconnects in either run. Measure both separately and record client location and sample coverage.

| Measure | Verified Phase 7 baseline | Phase 8 target |
| --- | --- | --- |
| Simultaneous authenticated sockets | 200, including spectators | 1,000 or more |
| Simultaneous funded tables | 25 | 200 or more |
| Sustained test duration | Short controlled runs | 24 hours |
| Economics | Operational Cloudflare costs and forecasts | Per-active-player cost and profitability using attributable revenue where available |

**Acceptance** — ramp staging load in measured steps with spending limits and stop conditions. Report funded players separately from spectators, latency percentiles, reconnects, payout correctness, wallet conservation and costs. Publish observed limits and test conditions before raising production capacity. These targets are separate from the current verified capacity.
