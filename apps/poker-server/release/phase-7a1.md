# Phase 7A.1 | Frontend acceptance fixes

Use this checklist with the [frontend guide](frontend.md) and the deployed `GET /api/openapi.json`. Existing clients can keep their tokens, IDs and response envelopes. Render messages for people and branch on codes.

## Sockets and club sync

- **S1** Add `browser=1` to table socket URLs. Handle the first `error` frame before assuming the join succeeded. Read `payload.code`. Invalid credentials give `AUTH_REQUIRED` (4001), missing or inaccessible tables give `TABLE_UNAVAILABLE` (4000), and a closed club tournament gives members `TOURNAMENT_CLOSED` (4000). HTTP clients retain handshake refusals.
- **S2–S3** Revocation now signals idle notification and table sockets for the affected sessions. On `SESSION_REVOKED`, discard credentials and stop reconnecting. On `TOKEN_EXPIRED`, refresh if possible. Both can close with 4003. A network failure can hide the last frame, so recheck access if the cause is unknown. Revoking other sessions leaves the caller connected.
- **S4–S5** Refresh club state on `club_changed` after an update or unban. Unbanning does not enroll a member. On archive, discard cached links and refetch the inbox and unread count. Archived club items are excluded from both.

See [browser refusals](phase-5b1.md) and [club behavior](phase-5b.md).

## HTTP errors

| Finding | Request | Response |
| --- | --- | --- |
| V1 | Friends and blocks | 400 `INVALID_PAGINATION` for malformed or repeated paging keys. Use decimal `limit` 1–100 and nonnegative integer `offset`. Offset alone selects 50 rows. Omit both for the full list. |
| V2 | Create a table or tournament | A malformed `clubId` gives 400 `INVALID_CLUB_INPUT` with `error.field` set to `clubId`. An inaccessible club gives 403 `CLUB_FORBIDDEN`. |
| V3 | Manage a public tournament without host permission | 403 `TOURNAMENT_FORBIDDEN`. Club permission failures retain `CLUB_FORBIDDEN`. |
| V4 | Read another player's profile or achievements | Private, deleted and missing profiles all give 404 `PROFILE_NOT_FOUND`. |
| V5 | Exceed a player request size or complexity limit | 413 `PAYLOAD_TOO_LARGE`. The global ceilings remain 1,048,576 bytes, 64 levels and 4,096 entries. Individual endpoints may impose lower limits. |

## League seasons

- **L1** [Finalized and archived seasons](phase-5c.md) release dates for reuse. Their names and historical results remain reserved. Active and paused seasons still block overlaps in the same league.
- **L2** On 409 `SEASON_CONFLICT`, read `error.reason`. Handle `TEMPLATE_MISSING`, `NAME_TAKEN`, `OVERLAP`, `SEASON_LIMIT`, `INVALID_TRANSITION` and `OPEN_GAMES`. On `STATE_CHANGED`, reload before deciding whether to retry.
- **L3** Bind 400 `INVALID_LEAGUE_INPUT` to `error.field`. A first game in the past points to `schedule.firstLocal`.

## Statistics

- **T1** Basic and advanced statistics share 30 reads per player in a rolling 60 seconds across sessions and Workers. Invalid queries count. On 429 `RATE_LIMIT_EXCEEDED`, wait for `Retry-After` seconds. Refusals do not restart the timer. Leaderboards and replay have separate budgets.
- **T2** For 400 `INVALID_STATISTICS_QUERY`, highlight the filter named by `error.field`. Treat an unknown key as untrusted text.
- **T3** Render [position rows](phase-6b.md) in response order, starting at the button. Missing positions have no samples. Older hands without seat data can contribute to `Unknown` at the end.
