# Phase 6B | Advanced player statistics

## Connecting a player dashboard

Call `GET /api/players/me/statistics/advanced` with the signed-in player's bearer token. No profile is required. The report always belongs to the session owner, including when a player has a public profile. Discard data on logout and account changes. Keep the existing [profile statistics and leaderboard](frontend.md) requests for other players and lifetime summaries.

The default report covers non-club cash hands in both variants and the most recent 30 UTC dates, including today. A password-protected non-club table counts as standard play. The oldest selectable date is today minus 89 UTC days. Only retained, completed hands in which the player was dealt cards can contribute.

| Parameter | Allowed values | Default |
| --- | --- | --- |
| `format` | `cash`, `tournament` | `cash` |
| `gameType` | `texas_holdem`, `omaha`, `all` | `all` |
| `scope` | `standard` for non-club games, `club` for all personal club play, `all` for both | `standard` |
| `interval` | `day`, `week`, `month` | `day` |
| `days` | Whole number 1 through 90, ending on `endDate` | 30 if no explicit start |
| `startDate` | Inclusive UTC date in `YYYY-MM-DD`. Omit `days` when supplied. | Derived from `days` |
| `endDate` | Inclusive UTC date in `YYYY-MM-DD` | Today |

For seven days of Omaha cash results, request `/api/players/me/statistics/advanced?gameType=omaha&days=7`. For weekly club tournament trends use `/api/players/me/statistics/advanced?format=tournament&scope=club&days=90&interval=week`. League events count as club tournaments. Changing the interval changes only the trend grouping.

Read the response under `data`. Use the resolved filters and dates returned with the report. Every completed response has these four sections.

- **summary** contains totals and weighted rates for the whole selection.
- **positions** has one row per observed position, including each row's sample sizes. Heads-up uses `BTN/SB` and `BB`. Other tables use `BTN`, `SB`, `BB`, and as applicable `UTG`, `UTG+1` through `UTG+3`, `LJ`, `HJ`, `CO`. Observed rows follow table order starting at the button. The combined order is `BTN`, `BTN/SB`, `SB`, `BB`, `UTG`, numbered UTG offsets, `LJ`, `HJ`, `CO`, `Unknown`. Position follows the occupied seats at the deal. Older incomplete seat layouts can return `Unknown`.
- **streets** always contains flop, turn and river, in order. Each row contains its betting counts and aggression rates.
- **trends** is chronological. Each row has inclusive `startDate` and `endDate`, the same metrics as the summary, and `cumulativeNetChips` and `cumulativeNetBigBlinds` from the beginning of the selection. Weeks start Monday UTC. Partial weeks and months stop at the requested boundaries. Empty periods carry the previous cumulative result forward.

For example, after one hand with two bets, one raise, one call and no folds after the flop, selected fields can look like this.

```json
{
  "summary": {
    "handsPlayed": 1, "trackedHands": 1, "handsWon": 1, "handsWonPercent": 100,
    "netChips": 54, "netBigBlinds": 27, "bigBlindsPer100": 2700,
    "vpipHands": 1, "vpip": 100, "pfrHands": 1, "pfr": 100,
    "bets": 2, "raises": 1, "calls": 1, "folds": 0,
    "aggressionFactor": 3, "aggressionFrequency": 75,
    "flopsSeen": 1, "wentToShowdown": 0, "wonAtShowdown": null
  }
}
```

## Interpreting the numbers

Show percentages on a 0–100 scale. Use a dash for `null` when the denominator is zero. Preserve actual zeroes. Rates are rounded to two decimals after aggregation. Display the sample size alongside each rate.

| Field | Definition |
| --- | --- |
| `handsPlayed`, `handsWon` | Settled hands and hands receiving any pot share. Split pots count as a win for each recipient. |
| `handsWonPercent` | Both basic and advanced statistics return `100 × handsWon / handsPlayed`. Four wins in eleven hands give 36.36. With zero hands, the advanced summary returns `null` and a basic statistics row returns `0`. |
| `netChips`, `netBigBlinds`, `bigBlindsPer100` | Awards minus settled contributions, the sum of each hand's net divided by its own big blind, and that sum times 100 divided by hands played. Uncalled returns are excluded. Tournament results measure playing chips only. Entry fees and prizes belong to separate reports. |
| `trackedHands` | Hands with a complete action log. Truncated logs contribute only to settlement and position totals. Compare with `handsPlayed` when showing coverage. |
| `vpipHands`, `vpip` | Hands with a voluntary preflop payment and their percentage of tracked hands. Posting a blind or checking for free does not qualify. |
| `pfrHands`, `pfr` | Hands with at least one preflop raise and their percentage of tracked hands. Multiple raises in a hand count once. |
| `bets`, `raises`, `calls`, `checks`, `folds` | Manual postflop actions. The first increase on a street is a bet. Further increases are raises. A short all-in that does not increase the wager is a call. |
| `aggressionFactor` | (Bets + raises) / calls. A ratio, displayed without a percent sign. |
| `aggressionFrequency` | 100 × (bets + raises) / (bets + raises + calls + folds). Checks and automatic actions are excluded. |
| `flopsSeen`, `showdowns`, `showdownWins` | Tracked hands still live at the flop, reaching a revealed showdown, and receiving a share at showdown. |
| `wentToShowdown`, `wonAtShowdown` | Percentage of flops seen that reached showdown and percentage of showdowns won. |

The summary includes `checks`, `showdowns` and `showdownWins` alongside the rates. Both aggression metrics use manual **postflop** actions only.

## Refresh and errors

Load when the player opens the dashboard or changes filters. Refresh after settlement. Keep only the latest request for the active account and filters. Responses are private and marked `no-store`. Private cards, identifiers of opponents, timing evidence and staff findings are absent.

- **200** returns a complete report, including for a new account.
- **202** returns `data.status = "preparing"` for unusually large uncached histories. Repeat the identical GET after the `Retry-After` interval, currently two seconds. Cancel on navigation. Do not show a partial graph.
- **400** `INVALID_STATISTICS_QUERY` identifies `error.field`, including the repeated or unsupported key. Combining `days` with `startDate` identifies `days`. A reversed range identifies `startDate`. This indicates invalid or repeated filters, an unsupported key, invalid dates or a range outside retention. A player ID cannot be supplied.
- **401** (string code `401`) requires a valid player session. Other players have no advanced report URL.
- **429** `RATE_LIMIT_EXCEEDED` includes `error.retryAfter` in seconds. Basic and advanced player statistics share 30 requests per rolling 60 seconds across tabs, sessions and Workers. Invalid 400 requests consume a slot. Refusals do not extend the window. Public leaderboard reads use a separate IP budget. Replay has its own budget. Honor `Retry-After`.
- **503** means the report is temporarily unavailable. Retry with backoff.

The server reads completed receipts in batches of at most 500, with up to 12 batches per request. Daily counts are cached privately and reused across filters. Late receipts rebuild the affected day when needed. The ten-minute maintenance job expires old aggregates. This feature requires no D1 migration and makes no changes to hand settlement or existing leaderboard formulas.
