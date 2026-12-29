# Phase 5A · Player inbox and live notifications

[Phase 5D](phase-5d.md) adds progression notices. Older clients can omit `inApp.progression` to preserve its current value.

[Phase 5B.1 integration changes](phase-5b1.md) cover silent updates, browser errors, seat watches and API validation.

## Player integration

Use the current player access token. HTTP routes require a Bearer token and return the normal JSON envelope. Successful results are under `data`. Keep local inbox state scoped to the signed-in account and clear it at sign-out.

| Method and path | Contract |
| --- | --- |
| GET /api/notifications | Newest first. Optional `limit` from 1 to 50, default 20. Pass `nextBefore` as `before` to read older rows. Returns `items`, total `unread` and nullable `nextBefore`. |
| POST /api/notifications/read | Send `{"ids":[21,19]}` with 1–50 IDs or `{"through":21}` to acknowledge everything through a known high-water mark. Replays and IDs belonging to another player contribute zero to `changed`. Other sessions receive a new snapshot. |
| GET /api/notifications/preferences | Read `inApp` and `quietUntil`. |
| POST /api/notifications/preferences | Replace the settings using the complete object below. Quiet time is an absolute UTC epoch in milliseconds, up to 30 days ahead. Use 0 to turn it off. |
| POST /api/notifications/invite | Send `tableId` and an accepted friend's `playerId`. Only currently listed public cash tables are eligible. A successful response contains `sent:true`. No seat, wallet hold or password is supplied. |
| GET /api/notifications/watch | List active watches under `data.watches` with `tableId` and `expiresAt`. |
| POST /api/notifications/watch | Send `tableId` and boolean `enabled`. A full public table can be watched once for up to 24 hours. A free seat immediately returns `watching:false, available:true`. A player can watch 20 tables. Set enabled to false to cancel. |

```json
{
  "inApp": {
    "social": true,
    "progression": true,
    "presence": true,
    "tables": true,
    "tournaments": true,
    "support": true,
    "announcements": true
  },
  "quietUntil": 0
}
```

Disabling a category affects future delivery. Quiet time preserves queued items and suppresses ordinary unsolicited alerts and optional mail. A manual sync, initial connection, read acknowledgement or security event can still update the inbox. Keep security alerts enabled. Verified address email choices for support updates and tournament reminders remain separate at `/api/account/notifications`. Social, table, result and announcement alerts stay in-app.

### Browser connection

Open one connection per signed-in device or tab. Supply two WebSocket subprotocol values. The server selects only the first. Never place the token in a URL, persistent client log or analytics event.

```js
const url = new URL('/api/notifications/socket?browser=1', backendOrigin)
url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
const socket = new WebSocket(url, ['primo.notifications.v1', accessToken])
socket.onmessage = ({ data }) => {
  const frame = JSON.parse(data)
  if (frame.silent) return refreshAffectedView(frame)
  if (frame.type === 'error') return handleSocketError(frame.payload)
  if (frame.type === 'notification_sync') replaceLatestPage(frame)
  if (frame.type === 'friend_presence') setOnline(frame.playerId, frame.online)
}
```

An initial `notification_sync` includes the latest 20 items, unread count and pagination cursor. The same snapshot arrives after changes. Clients can request another by sending the literal text `sync`. Reconcile by ID, discard stale pages after a snapshot, and use HTTP for older messages. Repeated delivery of a snapshot should never produce a second toast for an existing ID. Fetch `GET /api/friends` on reconnect for current presence. A player is online while any notification or table socket remains connected. Presence events are transient, scoped to accepted friends, and omitted during quiet time.

Use jittered reconnect backoff, starting at 500 ms and capped at 8 seconds. On 4003 obtain a fresh access token or sign in. On 1008 check the payload and frequency. The service permits eight notification sockets per account, ten explicit sync requests per socket per minute and 30 inbox HTTP mutations per player per minute. Honor 429 and Retry-After. Invitations are limited to one per sender and recipient per minute, with an additional five-minute deduplication bucket for the same table. Blocked pairs lose each other's social and invitation items. Unfriending removes outstanding table invites. A withdrawn or answered request disappears from the recipient's list.

### Item fields

Each item has numeric `id`, `kind`, nullable `actorId`, `username`, `ref`, `detail`, `createdAt` and nullable `readAt`. Times are UTC epoch milliseconds. Render text as plain text. Recheck the referenced resource before acting.

| Kind | Reference and meaning |
| --- | --- |
| friend_request, friend_accepted, friend_rejected | Friendship ID as text, actor ID and current username |
| table_invite, seat_available | Table ID. Seat availability can change before arrival. |
| tournament, tournament_result | Event ID. Reminders use the ten-minute schedule with a 15-minute window. Final results include `detail.place` and `detail.prize` in play chips. |
| security | Password reset completed. Sign in again. |
| support | Case ID. Fetch the case with player credentials. Private notes and internal cases are excluded. |
| announcement, service | Plain text in `detail.message` |

## Staff and operations

Only the separate staff console accepts `POST /api/admin/announcements`. An administrator selects one player or all eligible players under Operations. Include a UUID `requestId`, a `kind` of `announcement` or `service`, a 3–400 character `message` and optional `playerId`. Omitting the player ID targets all current opted-in inboxes. Reusing the request ID returns 409. An audit entry accompanies the write. Staging tests target synthetic players only.

Operations and Costs show inbox volume by event, socket updates, quiet suppressions, failures and estimated incremental resource use. A frame measures a server send, not a read. Read state requires an authenticated acknowledgement. Three push failures in the current and previous UTC hours trigger a service alert. Estimates use D1 row insertion and Durable Object request rates, including the incoming message ratio. The email panel reports email separately. These partial estimates are already represented in provider usage. Do not add them again to the hosting total.

Migration 0018 keeps the legacy social table and begins new inbox history at rollout. Five D1 triggers persist friend changes, prune stale relationships and aggregate delivery volume. The existing SQLite lobby directory handles hibernating WebSockets and seat watches. The hourly cleanup expires inbox rows and announcement keys after 30 days and retains hourly counters for 93 days. A disconnected client can recover committed rows using a fresh snapshot. A failed live push never changes wallet or tournament settlement.

Run `npm test` in the release directory, then the isolated staging staff suite and `node staging.cjs stage --profile`. The release gate checks role boundaries, two sessions, offline recovery, blocking, quiet time, session revocation, seat availability, tournament prizes and concurrent notification sockets before the funded load test. Keep the additive migration and existing Durable Object storage on a code rollback.
