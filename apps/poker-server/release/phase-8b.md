# Phase 8B | Verifying deals and investigating disputes

## Save a receipt before acting

For each cash or tournament hand, save the first `dealCommitment` from the
`game_started` payload or the initial `gameState` under that hand's `gameId`.
Keep the original value on reconnect. Compare subsequent values, including
`hand_complete`, with that original. Different tournament tables have distinct
game IDs. A history row can also contain `dealCommitment`. Never use that later value as the original receipt. Only the value observed before play can establish what was committed at the table. A commitment is a 64-character lowercase hexadecimal string.

After settlement, fetch `GET /api/games/{gameId}/replay` with the player's
bearer token. Use the standalone [verifier](verify-hand.mjs) in a secure browser
context or Node 22+. Keep it local. Do not upload the replay to a third party,
log hole cards or send them with a report.

```js
import { verifyHand } from './verify-hand.mjs'

const result = await verifyHand(response.data, saved.get(response.data.gameId))
```

| Result | Player experience |
| --- | --- |
| `verified` | Show “Visible cards and payout match”. Includes `visibleCards` and the contested `pot`. |
| `unavailable` | Show “Verification unavailable”. Applies to a missing live commitment, an older hand, unavailable private replay, missing blinds or truncated actions. |
| `mismatch` | Keep the original receipt, check the game ID, fetch the replay again and offer a dispute. |

A digest copied from history after settlement has no independent timestamp.
The verifier checks consistency with the saved value. It cannot attest to the
randomness of the server's choice, inspect hidden cards, establish identical
delivery to every client or authenticate the original action transcript.
Compare disputed actions with the live session. A mismatch alone cannot establish cheating.

## What the verifier checks

The engine shuffles 52 distinct cards with Web Crypto and Fisher–Yates,
discarding out-of-range random words before reducing to each index.
The replay includes `fairness` as null or a `primo.deal.v1` object with
`commitment`, ordered `digests` and authorized `openings` of the form
`{index, salt}`. The reference implementation uses UTF-8 JSON arrays,
SHA-256 and lowercase hex. Each group digest covers the protocol, the string
`group`, game ID, zero-based index, independent salt and ordered rank/suit pairs.
The root covers the protocol, table ID, game ID, game type, dealer ID,
ordered seat triples (player ID, seat, opening stack), blind triples
(player ID, type, actual amount) and all group digests.

For N seats in ascending order, indices 0 through N−1 hold each seat's
cards. N through N+2 hold the flop, turn and river. N+3 contains the three
burns and remaining draw order. Only the caller's cards, shown hands and
revealed board groups receive openings. Unrevealed groups stay salted.
The service retains digests alongside encrypted private replays for the
existing 90-day history window. No second deck is stored.

The verifier checks the visible cards for duplicates and replays reported chip
contributions from the actual blinds onward. It checks street boards, stack
changes, uncalled returns, side-pot eligibility, hand ranks, ties, clockwise
odd chips, awards and net results. Hold'em uses the best five of seven.
Omaha uses exactly two hole cards and three board cards.

## Request a review

Send an authenticated `POST /api/cases/hand-dispute` on the player origin.

```json
{
  "gameId": "6edddb45-e7d0-4953-88b4-b5f3977ab67f",
  "message": "Please review the uncalled amount on the river."
}
```

Include the optional `commitment` saved before acting when available.
Messages allow 3–1,200 characters after trimming. A successful response
contains `data.id`, `revision` and `state`. Follow up through
`/api/cases/{id}`. Invalid input returns 400 `INVALID_DISPUTE` with `error.field` identifying `message`, `commitment` or `gameId`. Missing,
expired and nonparticipant hands all return 404 `HAND_NOT_FOUND`.
Lookups share the 30-per-minute replay and equity budget, including misses.
New cases share the 10-per-day support limit. Respect 429 and Retry-After.
Use the existing support channel when the hand has expired.

## Staff procedure

1. Sign in on the separate staff console. In **Cases**, claim the dispute.
   Treat subject lines and player-supplied hashes as unverified evidence.
2. Select **Review settlement** to check participation, recorded commitment,
   contributions, pot layers, awards and refunds. Check truncation and
   compare **Replay hand** with the report. A balanced sum alone cannot
   establish that the right player won.
3. Open **Review signals** to see related accounts, point contributions,
   signal descriptions and hand examples. Check disconnects, player shortcuts,
   repeated home games, blind levels and network delays. Record contrary
   evidence and the reason for the decision in a **Private note**.
4. Resolve with a player-safe explanation. Keep other players' information
   and staff findings private. Reopen if new evidence arrives. Use the
   existing audited process for any separate enforcement or wallet action.

### Additional signals at default settings

| Signal | Points | Evidence for review |
| --- | ---: | --- |
| Directed showdowns | 45 | At least six qualifying heads-up cash losses of at least 10 BB after a manual call or all-in. At least 90% of qualifying outcomes go one way. Excludes splits and automatic play. |
| Alternating raises | 60 | The pair switches roles in the existing three-player raise pattern at least twice each way. Same-direction detections take precedence. |
| Action timing | 40 | At least 20 first manual decisions across two action types. Each type accounts for at least a third of samples and has a timing range within 40 ms. The two delays differ by at least 200 ms. |
| Paired timing | 35 | Possible linked accounts with at least 20 matching first actions within 40 ms across multiple heads-up cash tables, at least two action types and 500 ms of variation. At least 90% of eligible pairs must match. |

See [integrity review](phase-6a.md) for the other rules and staff permissions.
Timing samples now stay within game and club or league scope. No device
fingerprints, IP addresses, dispute claims or hidden cards contribute to the
score. Scores cap at 100 and indicate review priority. Flags never change a
wallet, account or seat. Staging calibration uses 1,000 simulated control
hands across 40 seats and six injected patterns. It measures fixture
regressions only. Track reviewed outcomes before changing thresholds.

No new database migration or secret is needed. A rollback to the prior build
leaves cases readable and stops issuing new receipts. Preserve the existing
replay encryption key and keep the launch settings unchanged.
