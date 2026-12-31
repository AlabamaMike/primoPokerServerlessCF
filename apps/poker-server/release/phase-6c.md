# Phase 6C | Private hand replay and decision equity

## Open a hand

Use the signed-in player's bearer token and the game ID from `GET /api/players/me/hands` under `data.history`. Both endpoints require a completed hand from the last 90 days in which this account was dealt cards. This covers cash, tournaments, clubs and both variants. A waiting seat, a spectator, club management and a public profile confer no access. Deal IDs are unique across tournament tables. The same player can appear on different boards in different rounds.

```js
async function review(base, token, gameId, decision) {
  const suffix = decision == null ? 'replay' : 'equity?decision=' + decision
  const res = await fetch(new URL('/api/games/' + gameId + '/' + suffix, base), {
    headers: { Authorization: 'Bearer ' + token }, cache: 'no-store'
  })
  const body = await res.json()
  if (!res.ok) throw Object.assign(new Error(body.error.message), {
    status: res.status, code: body.error.code, retryAfter: res.headers.get('Retry-After')
  })
  return body.data
}
const hand = await review(base, token, gameId)
const i = hand.decisions[0]
if (i !== undefined && hand.hero.source !== 'unavailable') {
  const result = await review(base, token, gameId, i)
  console.log((100 * result.equity).toFixed(1) + '%')
}
```

Keep cards in the current view only. Clear the view and cancel pending requests on logout or account switch. Exclude responses from telemetry, service-worker caches and shared hand links.

## Play back a hand

`GET /api/games/{gameId}/replay` accepts no query parameters. Read the following fields under `data`.

1. Seat players from `seats` in dealt order using their seat numbers. Show the dealer and blind markers. Subtract the **actual** amounts in `blindPosts` from each `openingStack` before playing actions. The scheduled big blind may exceed the actual post.
2. Show only `hero.cards`. The source is `private` for encrypted personal cards, `showdown` for the owner's public reveal or `unavailable` with an empty array. Older hands can lack opening stacks, seats, blind amounts or private cards. Use a dash for missing values. Avoid inferring a full blind or a zero stack.
3. Play `actions` in index order. Each frame includes the actor, phase, visible board, action, additional chips, whether the wager increased, automatic flag, number of live opponents, stack and pot before and after. Chips carry across streets in the pot. Highlight `own` actions using `decisions`, the zero-based indices of manual decisions in the full action list. An automatic fold or check appears in playback only.
4. `toCall` is the outstanding bet difference. `callCost` caps it at the remaining stack. `callPrice` is the call cost divided by the resulting eligible chips if betting ended now. It excludes any excess above the caller's total contribution and includes folded contributions up to that cap. For 90 facing 310 with four chips already in a heads-up pot, the price is 90 / 184, about 48.9%. On a free check with known bets, `toCall` and `callCost` are zero and only `callPrice` is null. An unknown price is also null.
5. The 128-action limit excludes blind posts. Only at the end reveal `settlement.communityCards`, including any all-in runout, and the public `settlement.showdown`. Apply `refunds` once. Animate individual pot awards or aggregate `winners` once. The authoritative net for each player equals award minus paid. Tournament chip gains are separate from wallet prizes. When `truncated` is true, mark the missing actions and jump from the last recorded action to settlement. The action limit is 40 for multi-table events or 128 otherwise.

## Uncalled bets and older hands

When the last opponent folds, return the unmatched chips to the bettor. With blinds of 1 and 2, the small blind adds 6 to reach 7 and the big blind folds. The action frames show 9 in the pot. At settlement the bettor gets 5 back in `refunds` and wins the contested 4. Each player has `paid: 2`. The winner's `award` is 4 and their net is +2. Apply the refund only when playing back the gross chip movements. The net and the final paid amounts already account for it.

Earlier records keep their original settlement. Some folds include the uncalled amount in both paid and awarded chips and have no separate refund. Display the recorded award and net. Avoid generating a second refund from action amounts or reclassifying historical statistics.

| Missing or incomplete data | Display behavior |
| --- | --- |
| A seat lacks `username`, `seat` or `openingStack` | Keep the player ID as the key. Use a neutral label and preserve the supplied order. Leave any unknown stack blank. |
| `blindPosts` is null | Actual posts are unknown. Skip the blind animation. Frame pots, stacks, outstanding call and price can be null. Scheduled blind values are unsuitable for reconstructing a short post. |
| A stack is missing with known blinds | The pot and `toCall` may still be present. Show a dash for null `stackBefore`, `stackAfter`, `callCost` or `callPrice`. Keep numeric zero distinct from null. |
| No private cards | Use the supplied hero source. A public showdown may supply the player's cards. For `unavailable`, render card backs and disable equity. Never guess folded cards. |
| Missing table name, tournament round or board number | Fall back to the table ID and omit unavailable event labels. |
| Empty decisions or truncated actions | Allow playback of the recorded actions and final settlement. Offer equity only for indices in `decisions` with known hero cards. |

## Analyze one decision

`GET /api/games/{gameId}/equity?decision=0` accepts exactly one index from `decisions`. Request it when the player selects a decision. The response echoes `gameId` and `decision` and carries `model: "uniform_random"`. The endpoint returns `equity` as a fraction between 0 and 1, along with the method, board, phase, opponents, call price and trial counts. In each trial a win contributes one, a loss zero and a tie one divided by the number of winners. For multiway ties, use the returned equity directly. Wins, ties and losses add up to trials.

The model assigns uniformly random cards without replacement to the opponents still in the hand, including all-ins, and completes the board. It uses only the player's cards and the board then visible. Actual opponent holdings, later folds, future streets, betting ranges and known final results have no influence. Hold’em uses any five cards. Omaha High requires exactly two hole cards and three board cards.

- `exact` covers all 990 opposing hands on a heads-up Hold’em river.
- `monte_carlo` uses repeatable samples, 4,096 in Hold’em and 1,024 in Omaha. Label these as estimates. Show one decimal place at most.

Equity estimates the share of a single equally contested showdown. It does not price separate side pots, future betting, opponent tendencies, tournament payouts or fold equity. Avoid turning the comparison with call price into a recommendation.

## Responses and retention

| Status | Handling |
| --- | --- |
| 400 | `INVALID_REPLAY_QUERY` means a malformed UUID, a query on replay, or an absent, duplicated, malformed or unexpected equity parameter. `INVALID_DECISION` means the index is missing from the hand or belongs to an opponent or automatic action. |
| 401 | Restore the signed-in player session. |
| 404 | `HAND_NOT_FOUND` means the hand is in progress, expired, unavailable or belongs to another player. This lookup counts toward the limit. Try the first read on hand completion. A new hand may be available immediately, but publication is asynchronous. Retry a recent known hand with backoff. |
| 422 | `CARDS_UNAVAILABLE` disables equity. Playback still works. |
| 429 | `RATE_LIMIT_EXCEEDED` applies to both routes. Wait at least the number of seconds in `Retry-After` before trying either route again. |
| 503 | Retry later. |

Replay and equity share **30 lookups per player in a rolling 60 seconds**, across tabs, sessions and Worker instances. Each accepted lookup consumes a slot, including a 404, `INVALID_DECISION` or `CARDS_UNAVAILABLE`. Authentication and query syntax checks happen first. A 429 does not extend the window. The oldest lookup expires first, so one retry slot may open before the others. Avoid polling a missing hand. Wait until it appears in the player's history.

New deals store each seat's cards as a separate authenticated ciphertext in a private replay record. The table derives a per-game AES-GCM key from the existing environment-specific database encryption secret using HKDF. The authenticated context includes both game ID and owner ID. Only the owner's envelope can be returned to the authenticated Worker. The private record expires with the hand. Existing history, player statistics, staff reviews and table snapshots receive no envelopes or newly exposed cards. Rotating or losing the key makes older private cards unreadable. Public showdown fallback still works. No key is required for play, settlement or historical public data.

Operationally, the lobby stores one additional SQLite record per new hand, with cascading cleanup on hand deletion. Replay reads use the player's indexed deal and a single hand. The lobby also keeps up to 30 lookup times per active reader in SQLite and prunes expired rows on new windows. Simulation runs on demand in the request Worker, outside the lobby and the betting engine. No D1 migration or new Cloudflare binding is needed.
