# Phase 7E — Competitive rankings and seasons

Use the new rankings API for competition. The [existing leaderboards](frontend.md) continue to report historical statistics. [Club seasons](phase-5c.md) have their own scoring and calendar. Rankings never change wallet balances, stakes, seats, matchmaking, XP, prizes or cosmetics.

## Player integration

Use the **player Worker** with the player's bearer token. All four endpoints require a valid player session. Read `data` on success and `error.code` on failure. Server dates are Unix milliseconds in UTC.

| Method and route | Inputs | Result |
| --- | --- | --- |
| GET `/api/rankings/seasons` | None | `serverTime`, `seasons` newest first and versioned `rules` |
| GET `/api/rankings` | Optional `season`, `ladder`, `limit`, `offset` | `season`, `ladder`, `entries`, `pagination` |
| GET `/api/rankings/me` | Optional `season`, `ladder` | The signed-in player's private progress and standing |
| POST `/api/rankings/visibility` | Exactly `season` and boolean `visible` | The saved publication choice for both ladders |

1. Load the catalog. Use its first season ID in the selector. Default to the current season and `cash` ladder. The other ladder is `tournament`.
2. Load the board and personal progress. Render `rank` from the server. Keep `optedIn`, `publicProfile` and `qualified` distinct. A player can qualify privately.
3. Ask before publishing. Explain that players with a public profile can share both ladders for the selected quarter, including earlier eligible play in that quarter. Start each new season with sharing **off**. Send a complete JSON request such as the example below, substituting the current season ID.
4. Refresh on return to the foreground, after settlement, and after profile or visibility changes. Clear personal results on logout. Avoid polling every second.

```json
{"season":"2026-Q4","visible":true}
```

Set `visible` to false to withdraw from either an active or retained season. Enabling publication requires a public profile and an active season. A private or deleted profile and an active ban suppress publication even when the opt-in is still set. Returning to a public profile can restore visibility. Explicit withdrawal stops this. A player cannot rejoin after the quarter ends.

## Reading the results

A board entry contains only `playerId`, `displayName`, `games`, `rating`, `tier` and `rank`. Pagination returns `total`, `limit` (default 20, range 1–50), `offset` (default 0) and nullable `nextOffset`. Rankings span pages. Equal ratings share a rank and sort by player ID within the tie. Two players tied at first are followed by third. Refresh a changing board before relying on a page position.

Personal results include `season`, `ladder`, `rating`, `games`, `tier`, `qualified`, `remainingGames`, `remainingOpponents`, `recentRatings` (last ten updates, oldest first), `publicProfile`, `optedIn`, `rank`, `finalRank` and `champion`. A null tier indicates provisional play. A null rank means there is no currently visible place. A final rank remains available privately after withdrawal. Use `champion` only for a finalized win.

## Scoring version 1

Both ladders begin at 1,000. The system adds the sum of individual result points divided by the number of results plus a fixed number of neutral results, rounded with JavaScript Math.round. This dampens swings in small samples. Ratings are performance scores and do not predict head-to-head win probabilities.

| Ladder | Result points | Neutral results | Minimum to qualify |
| --- | --- | --- | --- |
| Cash | Divide the player's net chips by that hand's big blind. Cap at ±20 big blinds and multiply by ten. Round the magnitude to the nearest integer and restore its sign. | 20 | 10 hands against at least 3 distinct opponents |
| Tournament | In an N-player completed event with finishing place P, round `200 × (N + 1 − 2P) / (N − 1)`. Tied eliminations use the midpoint of the places they occupy. | 3 | 3 completed events against at least 3 distinct opponents |

Only settled public games count. Hold'em and Omaha share the same ladders. Private, password-protected and club games are excluded. Joining, spectating, registering or playing a cancelled tournament gives no result. Tournament hands do not also score as cash. The server uses settlement receipts, with duplicate protection for retried hands and completed events. No client can submit a score.

The tier floors are Bronze 800, Silver 975, Gold 1,000, Platinum 1,025 and Diamond 1,050. Use the catalog values in the UI. For example, ten hands each losing half a big blind produce −50 points, a 998 rating and Silver after qualification.

## Rollover and archive

Season IDs follow `YYYY-Q1` through `YYYY-Q4`. Each `active` quarter includes its `startsAt` and excludes its `endsAt`. The first season starts scoring at `scoringStartsAt` when this release initializes the directory. Older results are not backfilled. A tournament counts in its completion quarter.

At the boundary the new season starts with fresh scores and visibility choices. The previous season enters `settling` for 48 hours so late receipts can reach their original quarter. At `locksAt` scoring closes. The hourly job or first standings read then freezes the eligible published places. All tied winners share the championship. Later privacy changes can leave gaps without promoting another player. The catalog retains the current and up to seven earlier quarters.

Count settled eligible hands for each player. A player seated after the deal starts with the next hand. For example, if two players join during hand one, the four players can have 11, 11, 10 and 10 hands after eleven deals. Compare each player’s own history before interpreting a difference.

## Errors and operations

| HTTP | Code | Client action |
| --- | --- | --- |
| 400 | INVALID_RANKING_INPUT | Check for duplicate, unknown or invalid query fields or an invalid JSON body. |
| 401 | Authentication failure | Restore the player session. |
| 404 | SEASON_NOT_FOUND | Refresh the catalog and select an available season. |
| 409 | PUBLIC_PROFILE_REQUIRED | Explain visibility and let the player choose whether to change profile privacy. |
| 409 | SEASON_CLOSED | Publication is closed. Withdrawal is still available. |
| 429 | RATE_LIMIT_EXCEEDED | Honor Retry-After. The routes share 30 valid requests per player per fixed minute. |
| 503 | No stable code. Use the HTTP status. | Back off and refresh. Do not show stale private names. |

The existing lobby Durable Object maintains the scores in its SQLite storage. No new D1 migration, Worker binding, secret or timer is needed. Preserve the lobby on rollback. An older Worker will not score games played during rollback. Verify under a controlled clock before changing season boundaries or scoring rules.
