# Phase 5B.1 | Live updates and API errors

This guide covers the changes to the [club API](phase-5b.md), [inbox](phase-5a.md) and [player API](frontend.md). The success body is under `data`. Read `error.code` rather than comparing translated messages. Times other than `retryAfter` are Unix milliseconds.

## Browser integration

Add `browser=1` to the notification socket URL or table socket URL. Keep sending the notification token in the second subprotocol slot after `primo.notifications.v1`. A refused browser connection can briefly open to deliver a single error and close. Wait for the initial snapshot before enabling controls.

```json
{"type":"error","payload":{"code":"CONNECTION_LIMIT","error":"Too many notification connections","retryAfter":10}}
```

| Connection | Error code | Close | Recovery |
| --- | --- | --- | --- |
| Notification handshake | `INVALID_PROTOCOL` | 4001 | Supply the protocol and access token. |
| Notification handshake | `AUTH_REQUIRED` | 4001 | Authenticate again. |
| Ninth notification connection or fifth table connection | `CONNECTION_LIMIT` | 4008 | Close another tab and honor `retryAfter` in seconds. |
| Spectator choosing an invalid board | `INVALID_TABLE_NUMBER` | 4000 | Refetch the tournament and select an available board. |
| Table handshake | `AUTH_REQUIRED` | 4001 | Sign in again. |
| Table handshake | `TABLE_UNAVAILABLE` | 4000 | Refresh the lobby. Missing and inaccessible rooms are indistinguishable. |
| Club event handshake | `TOURNAMENT_CLOSED` | 4000 | Return to the club calendar. Only members receive this reason. |
| Established table session | `SESSION_REVOKED` or `TOKEN_EXPIRED` | 4003 | Sign in again. |
| Established notification session | `TOKEN_EXPIRED` | 4003 | Refresh the token and reconnect. |
| Established notification session | `SESSION_REVOKED` | 4003 | Clear the authenticated view and sign in again. |

HTTP clients without browser mode receive 401 on failed notification authentication or protocol negotiation, 429 at capacity, and 400 on invalid board selection. A browser may lose the final frame or fail protocol negotiation itself. Do not infer a password reset or ban from 1006 or an unspecified 4003. Table socket 4003 can also mean club or community removal or an account restriction. Use the preceding frame when available. If it is missing, revalidate the session and room membership before reconnecting. On logout, reset or account revocation the server signals affected sessions directly. Unaffected tabs retain access. The idle check remains a fallback. Clear local state on the error frame without waiting for the transport to finish closing.

## Silent changes and catch-up

Each signed-in notification socket can receive these additional frames even while quiet. They contain no queued message bodies. Replace the badge with `unread`, skip toasts and refresh the indicated data. Example identifiers below are abbreviated.

```json
{"type":"club_changed","clubId":"club-id","action":"role","unread":1,"silent":true}
{"type":"friendship_changed","ref":"42","unread":0,"silent":true}
{"type":"preferences_changed","unread":0,"silent":true}
```

- On `club_changed`, including `update` after a rename and `unban` for the affected player, refresh the club list and the open lobby. Clear protected data immediately if access ends. Recheck `canManage` when the player's role changes. A successful change with `synchronized:false` is committed. A room will recheck access on its next activity.
- On `friendship_changed`, remove the cached request with that friendship ID and reload friend lists. The same notification can follow the removal of an accepted friend.
- On `preferences_changed`, read `GET /api/notifications/preferences` for current settings.
- Ordinary alerts remain quiet. The lobby persists a wake-up time and sends `notification_sync` after quiet time expires or is cleared. Extending quiet time postpones delivery. Deduplicate by inbox ID. An explicit sync or reconnect still retrieves the current inbox.

## Seat watches and invites

`GET /api/notifications/watch` lists the caller's active watches. No body is needed. A watch ends when fulfilled, cancelled or expired. Only public cash tables qualify.

```json
{"success":true,"data":{"watches":[{"tableId":"table-id","expiresAt":1893456000000}]}}
```

Use `POST /api/notifications/watch` with `tableId` and `enabled`. An immediately available seat returns `watching:false, available:true`. Otherwise a watch lasts up to 24 hours. On a seat alert, refetch availability before committing chips. Send `tableId` and `playerId` to `POST /api/notifications/invite`. Both actions count toward the 30 notification mutations per minute, including rejected attempts.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 404 | `TABLE_UNAVAILABLE` | Missing or inaccessible table, including a club table. |
| 409 | `WATCH_LIMIT` | The caller already watches 20 other tables. |
| 409 | `SELF_INVITE` | The target is the sender. |
| 409 | `DUPLICATE_INVITE` | The same table invitation was sent recently. Read `retryAfter` in seconds for this and the cooldown response. |
| 409 | `INVITE_COOLDOWN` | Another invitation to this recipient must wait. |
| 409 | `INVITE_UNAVAILABLE` | The invitation cannot be delivered. Relationship, block and privacy details remain private. |
| 429 | `NOTIFICATION_RATE_LIMIT` | Wait for the HTTP `Retry-After` interval. |

```json
{"success":false,"error":{"code":"INVITE_COOLDOWN","message":"Wait before inviting again","retryAfter":42}}
```

## Player data and validation

- `GET /api/friends`, request lists and `GET /api/blocks` accept a single decimal `limit` (1–100) and `offset` (zero or greater). With no parameters the complete list is returned. Offset alone defaults to 50 rows. Invalid or repeated values return 400 `INVALID_PAGINATION`. Player search accepts 1–64 characters and a limit of 1–50.
- `GET /api/tournaments` accepts a limit of 1–50. Invalid limits return `INVALID_ACTIVITY_QUERY` with `field: "limit"`. Leaderboards use `INVALID_QUERY`. Public and club events both carry `canManage`. Unauthorized public event management returns 403 `TOURNAMENT_FORBIDDEN`. Club games use `CLUB_FORBIDDEN`. Malformed club IDs on table or tournament creation return 400 `INVALID_CLUB_INPUT` with `field: "clubId"`.
- Global request limits are 1,048,576 bytes, 64 JSON nesting levels and 4,096 entries. Exceeding a limit returns 413 `PAYLOAD_TOO_LARGE`. Some routes enforce smaller body sizes.
- Friends include a public `displayName` or the username fallback. Report cases include `target` and `targetUsername`. Private profiles remain private.
- Friend errors include `INVALID_INPUT` with `field`, `INVALID_FRIEND`, `PLAYER_NOT_FOUND`, `FRIEND_REQUEST_NOT_FOUND`, `PLAYER_BLOCKED` and `FRIENDSHIP_CONFLICT`. A malformed receiver ID is 400. A valid unknown UUID is 404.
- Notes and blocks use `INVALID_NOTE`, `NOTE_TOO_LONG`, `NOTE_NOT_FOUND`, `INVALID_PLAYER`, `INVALID_BLOCK_REASON`, `BLOCK_NOT_FOUND`, `PLAYER_BLOCKED` and `PLAYER_NOT_FOUND`. Invalid pagination or search uses `INVALID_PAGINATION` or `INVALID_SEARCH`.
- Email preferences can return `EMAIL_VERIFICATION_REQUIRED`. Password confirmation can return `PASSWORD_REQUIRED`. Deposits beyond 50,000 chips per UTC day return `DAILY_DEPOSIT_LIMIT`, `limit` and `resetAt`.
- `INVALID_ACTIVITY_QUERY` and `INVALID_LOBBY_QUERY` identify the offending `field`. Validate lobby `limit` from 1 to 100, page from 1, nonnegative numeric cursor or offset, and `seats_available` as 0–9 or an ascending range such as `1-4`. Choose `game_type` or `gameType` with `texas_holdem`, `holdem` or `omaha`. Stakes accept low, medium, high or a blind pair such as 5/10, comma-separated. Sort by players, stakes, avgPot or handsPerHour with optional `_asc` or `_desc`. Unsupported values now return 400.

## Release checks

The staged test suite verifies browser refusal frames with Chromium, two-session quiet catch-up and permission changes. The staging wallet follows the configured overnight review window (02:00–06:00 UTC). In that window, tests require review, no withdrawal, no balance change and refusal of an unbacked refund. Outside the window they require a completed withdrawal, concurrent refund replay and rejection of a second refund. Fixed-time unit tests cover both outcomes on every build.
