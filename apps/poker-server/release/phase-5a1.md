# Phase 5A.1 · Player access and game recovery

[Phase 5B.1 integration changes](phase-5b1.md) cover silent updates, browser errors, seat watches and API validation.

The [frontend guide](frontend.md) covers password validation, restrictions and appeals, sessions, support cases, friend requests, notes, table sockets, tournament assignments and history. Existing clients keep the array of cases and the default spectator board. Browser clients opt into a readable socket cap with `browser=1`. Keep staging mail restricted to approved recipients. The new session labels are coarse, self-reported hints. They are unsuitable for account decisions.

## Tournament movement

With six entrants at two three-seat tables, one knockout on board one left two and three survivors. The old target sizes forced three on board one and two on board two. That moved a player without improving balance. Fullest retained boards now receive the extra seats first, with board number breaking ties. Broken tables still consolidate after the last hand of the round finishes. The original reported incident has no event trace, so the link to this specific behavior is unconfirmed.

The regression suite exercises 126 starting fields across three to nine seats per table, removing one player per round through heads-up play. Checks cover capacity, a maximum size difference of one, unique seating, preservation of holds, valid dealers and actors, and no movement when already balanced. Other tests exercise simultaneous eliminations, interrupted payout recovery and final-table consolidation. On a recurrence capture the event and round privately, board sizes, surviving seat assignments, stacks and hold reconciliation before and after the next deal. Do not log tokens, raw hold identifiers or cards.

## Split audit

A read-only count before rollout found five hands in production history, none reaching showdown. The four originally reported splits could not be reconstructed. Staging had 29 hands with 36 tied pots. Independent scoring of the recorded showdown cards for those pots matched all 36 sets of winners. The staging tests contain scripted play and are unsuitable for estimating population frequencies.

From this directory run `AUDIT_SAMPLES=3000 node --test --test-name-pattern=exhaustive cash.test.cjs`. Each cell below covers 3,000 seeded random deals. A split hand has at least one pot with multiple awards. The last column counts hands paying different pots to different players with no tied pot. Refunds are separate.

| Variant | Players | Equal stacks, split hands | Unequal stacks, split hands | Unequal stacks, distinct winners only |
| --- | ---: | ---: | ---: | ---: |
| Hold’em | 2 | 119 | 126 | 0 |
| Hold’em | 3 | 130 | 188 | 888 |
| Hold’em | 6 | 248 | 398 | 1,690 |
| Omaha High | 2 | 34 | 38 | 0 |
| Omaha High | 3 | 73 | 100 | 975 |
| Omaha High | 6 | 193 | 268 | 1,760 |

Across 36,000 simulated preflop all-ins, settlement agreed with exhaustive independent five-card scoring on all 66,000 pots. Equal stacks commit 100 chips each. Unequal stacks commit 100, 200 and so on. The audit checks contributions, awards, refunds and total chips. It isolates hand evaluation and pot eligibility from the production shuffle and betting behavior. No change to the payout algorithm was indicated.

## Release

Migration 0019 adds a child table for session labels. It can remain during rollback. Revocation counts deleted sessions directly because database change counts also include dependent labels. Existing sessions display Unknown until sign-in. The deployment workflow checks staging on both sides of a funded redeploy when the backend version changes, then runs staff, player and load tests before any production migration or upload. Staging policy frames report receipt and close initiation times. Client elapsed time includes earlier frames in the queue and the connection close handshake.
