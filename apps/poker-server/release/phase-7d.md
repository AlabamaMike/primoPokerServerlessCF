# Phase 7D — Engagement and player retention

The player home screen can now show a private activity calendar, a personal weekly goal and a comparison with the previous week. Players can save a recap to their inbox or opt into weekly delivery. These features have no effect on chips, prizes, XP, cosmetics or rankings.

## Integration

Use the player Worker with the signed-in player's bearer token. Read `data` on success and `error.code` on failure. Keep state scoped to that account and clear it at sign-out. All times are Unix milliseconds in UTC. No endpoint takes a player ID or query parameters.

| Method and path | Request | Response |
| --- | --- | --- |
| GET `/api/engagement` | No body | Private board |
| POST `/api/engagement/preferences` | Both settings in the JSON below | Updated board |
| POST `/api/engagement/recap` | Empty JSON object `{}` | The saved seven-date snapshot |

```json
{
  "weeklyGoalDays": 3,
  "weeklyRecap": true
}
```

Default to no goal and an unchecked recap option. Set `weeklyGoalDays` to an integer from 1 through 7 or null to clear it. Set `weeklyRecap` to false to stop future weekly deliveries. Neither choice requires the other. Changing a goal immediately re-evaluates the current week, including play before the change.

## Reading the board

- `calendar` has 28 consecutive UTC dates, oldest first, including today. Each item has `startsAt` and `hands`. A day counts once if the player was dealt into any completed cash or tournament hand, including private and club games. Sitting down, spectating and logging in do not count.
- `currentWeek`, `previousWeek` and `recent` have `startsAt`, `endsAt`, `activeDays` and `hands`. The end is exclusive. Weeks begin Monday at midnight. Recent covers the calendar. Periods including today report progress as of `serverTime`. `lastHandAt` is null if there were no hands in this window.
- `streak.currentDays` and `streak.bestDays` count consecutive active dates within the calendar. If today is still empty, yesterday's streak remains current until midnight. Both values are capped at 28. Missing a date carries no penalty.
- `preferences` returns the two settings plus `nextRecapAt`, the next scheduled eligibility time or null. `goal` is null or an object with `days`, `remaining` and `met`. Refresh after `hand_complete` when the dashboard is visible, on return to the foreground and at a date boundary. Ordinary hands have no dedicated progress frame. If settlement is still being published, retry once after a short delay.
- `suggestion` is a navigation hint. Map `explore_tables` to the [lobby](phase-7c.md), `review_history` to [hand history](phase-6c.md), `review_challenges` to [challenges](phase-6d.md), and `view_goal` or `set_goal` to the goal panel. Never auto-join a table or place a bet.

## Recaps and privacy

The manual action saves a snapshot of today and the previous six UTC dates. Repeating it in the same Monday–Sunday week returns the original snapshot, even after additional play. A manual save does not opt the player into automatic messages.

Automatic delivery starts the next Monday and summarizes the preceding completed week. It skips inactive weeks and missed older weeks. The existing ten-minute job processes up to 25 due accounts per run. Delivery may follow the eligibility time. The scheduler rechecks subscription and progression notification preferences when it saves the item.

Both routes use [inbox](phase-5a.md) kind `activity_recap`. The `detail` payload contains the four period fields plus `automatic`. Manual and automatic snapshots are independent. Quiet time delays live notification. Turning off `inApp.progression` suppresses new recaps. Existing snapshots remain subject to normal inbox retention. No email is sent.

| HTTP | Code | Client behavior |
| --- | --- | --- |
| 400 | INVALID_ENGAGEMENT_INPUT | Send exactly the required fields and no query string. |
| 401 | Authentication failure | Refresh the player session. |
| 409 | NO_RECENT_ACTIVITY | No completed hand is available to summarize. |
| 409 | RECAP_DISABLED | Check notification settings. Keep the dashboard available. |
| 429 | RATE_LIMIT_EXCEEDED | Honor Retry-After. The three routes share a budget of 30 valid requests per player per fixed minute. |

## Operations

Migration `0025_engagement.sql` adds per-player preferences with a cascading foreign key and a due-time index. Existing players start with no row. The lobby reads indexed deal receipts and stores only request counters for this feature. No new Cron Trigger, secrets or bindings are needed. On rollback keep the additive schema and inbox history. Previous Workers ignore the schedule. The [7B dashboard](phase-7b.md) continues to measure cohort retention from completed hands independently of recap preferences.
