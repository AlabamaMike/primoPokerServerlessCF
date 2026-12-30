# Phase 7B · Player analytics and beta operations

## Submit feedback from the player client

Send `POST /api/feedback` with the player's bearer token and JSON. Let the player review the message. Never automatically attach browser state, cards, access tokens, payment details or logs.

```json
{
  "category": "bug",
  "area": "table",
  "rating": 3,
  "subject": "Seat status after reconnect",
  "message": "I returned to the lobby and the table still showed my seat as reserved."
}
```

| Field | Values |
| --- | --- |
| category | `bug`, `idea`, `experience` |
| area | `lobby`, `table`, `tournament`, `club`, `wallet`, `account`, `other` |
| rating | Optional integer 1–5 |
| subject | 3–100 characters after trimming |
| message | 1–2,000 characters after trimming |

Reject unknown fields locally. The server sets the owner and backend release. Success returns 200 with `{"success":true,"data":{"id":"<case UUID>","revision":1,"state":"open"}}`. Link to the existing [support conversation](frontend.md) using `GET /api/cases/{id}`. Each successful POST opens one support case. After a timeout refresh the player's case list before offering to submit again.

- 400 `INVALID_FEEDBACK` includes `error.field`. Highlight the field, or display a general message for `body`.
- 401 requires sign-in. 405 indicates the wrong method. 413 `PAYLOAD_TOO_LARGE` includes the 16 KiB player-safety body limit.
- 429 `DAILY_CASE_LIMIT` shares the 10-case rolling 24-hour budget with support. Honor `Retry-After` in seconds.
- A transient failure can return 503. Preserve the player's draft only while they remain signed in.

## Administrator workflow

Sign in to the [dedicated console](https://primo-poker-admin.alabamamike.workers.dev/), then choose **Analytics**. Only administrators may read this report. Other staff roles retain their existing permissions. Open **Cases** to review and answer a report. Feedback uses a labeled support subject and the existing assignment, audit and private note rules.

Select a range of 1–31 inclusive UTC dates within the last 60 days. The default is 14 days ending today. Use **Latest 31 days** to include a day-30 follow-up. **CSV** exports the corresponding aggregate table. Cells without observations appear as a dash in the console and are blank in CSV. The last day is partial if it includes today.

The console calls `GET /api/admin/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD` on the staff origin with its existing secure session. Success wraps the report in `data`. Duplicate, unknown and invalid query keys return 400. Anonymous requests return 401, other roles 403 and writes 405. Successful reads and role denials are audited. The report contains aggregates. It excludes player identifiers, IPs, card values, invitation codes and case text. Small groups can still reveal information. Keep exports internal.

## Reading the report

| Section | Interpretation |
| --- | --- |
| Player activity | A player counts once if dealt into a completed hand, including club games. Daily, 7-day and 30-day rolling counts include the displayed date. New active players signed up on that UTC date. Returning players registered earlier. Player hands count each participant. |
| Sessions | A new session starts on the first completed hand of a UTC day or after a gap over 30 minutes. Duration runs from the first hand's estimated start to the last completion. Concurrent tables share a player session. Missing first-hand duration contributes zero. |
| Inactivity | Share of participants in the preceding seven days absent from the last seven, ending on the selected date. This is a short-term inactivity indicator. |
| Registration | Signups in the selected dates, current email verification, and players who completed a hand by the end date. Verification is optional. The conversion denominator is signups. |
| Retention | An exact UTC day 1, 7 or 30 return requires a completed hand on that day after signup. Only signups old enough at the end date are eligible. An empty denominator is unavailable. |
| Invitation groups | Compare signups, conversion, retention and distinct users of cash, tournaments, clubs and Omaha. Features overlap. Groups reflect redeemed invitations. No invite means no recorded redemption. |
| Seats | Cash wait runs from a funded seat to the first deal. Abandonment divides departures before first deal by resolved waits. Occupancy divides dealt seats by available cash seats at deals. Outstanding waits are excluded. |
| Connections | Last-socket losses while seated, seated reconnects during grace and automatic folds cover cash and tournament play. Multiple tabs are counted as a single presence. A disconnect can be intentional. |
| Games and events | Top 50 combinations by completed hands, game variant, format and big blind. Tournament rows use creation dates, current entrant counts and capacity. Completion divides completed by completed plus cancelled. Open events have no final outcome yet. |
| Releases | Worker traces estimate calls and mean CPU and wall time. Slow calls exceed 500 ms. Exceptions and 5xx outcomes count as errors. Login and registration POST outcomes are collected without application sampling from Phase 7B, including retries. Provider delivery may be delayed or incomplete. |
| Feedback | Reports, number rated and mean rating by release, area and category. Free text remains in support cases. |

## Costs and alerts

Costs use the calendar month containing the selected end date. Estimates are in USD. The **Costs** tab includes provider coverage and account invoices. Unit allocations divide modeled project charges by measured active players, occupied player-hours, completed hands and tournaments. Monthly scenarios for 100, 500, 1,000 and 10,000 distinct active players scale variable usage per player while retaining storage, the assigned fee and competing account usage. These are estimates. A partial month, light traffic or synthetic staging traffic can distort them. Concurrency scenarios remain separate.

The hourly operations job and manual Operations view check the last complete UTC hour. At least 20 attempts with 30% or more failures trigger a sign-in or registration alert. At least 10 last-socket losses reaching half the seated connections trigger a disconnect alert. A projected spending increase triggers a budget alert when it exceeds the configured spike factor and rises by at least USD 1 over the mean of at least six preceding hourly forecasts within the same month's last 24 hours. Existing wallet, stall, runtime error, provider and budget checks remain active.

Operations shows current and historical warnings. The [hourly health workflow](phase-4b.md) uses the existing service, telemetry and budget notification preferences. Review the console for details. Phase 7B does not change notification destinations or player access policy.

## Release and recovery

Migration `0024_beta_feedback.sql` adds metadata keyed to the existing support ticket with cascading deletion. Ticket, message and metadata commit together. No balance or staff migration is required. Seat counters travel with existing directory updates and replace the prior room-hour snapshot on retry. They expire after 93 days. Older periods have no new seat or authentication counters. Activity and retention use the existing 90-day hand window.

The report reads hand history in bounded internal slices and aggregates signup IDs only within the authenticated service. More than 12,000 active player-days per slice triggers subdivision. A day above that limit or more than 20,000 signups per selection fails the report instead of silently truncating it. Try a shorter range. The release has no new secrets or bindings.

The release workflow applies the migration on isolated staging, checks browser access, aggregate exports, roles, feedback privacy, cohorts, gameplay, recovery and load, then promotes the verified artifact. Normal rollback restores Worker versions and leaves additive tables in place. Preserve support records.
