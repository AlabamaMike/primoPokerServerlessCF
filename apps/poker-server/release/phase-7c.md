# Phase 7C — Cash game matchmaking

Use the **player Worker** and the player bearer token for every request. Start with `GET /api/matchmaking` on login, reconnection and return from the background. All paths below are relative to `/api/matchmaking`. Use JSON bodies for POST, an optional `?tableId=<uuid>` on GET for private seat consent (see [Phase 7F](phase-7f.md)), UUIDs for IDs and integer Unix milliseconds for times. Read successful results under `data` and errors under `error.code` and `error.message`.

| Method and path | Body | Result |
| --- | --- | --- |
| GET base path | None | Private status |
| POST `/preferences` | Any subset of the settings below | Updated status |
| POST `/quick-seat` | `{idempotencyKey, preferences?}` | Funded seat receipt |
| POST `/queue` | `{tableId?, startsAt?, preferences?}` | Status with a ticket |
| POST `/accept` | `{ticketId}` | Funded seat receipt |
| POST `/cancel` | `{ticketId}` | Status after removing a ticket |
| POST `/consolidation` | `{tableId, enabled}` | Updated consent for this seat |

## Preferences and Quick Seat

Default settings are shown below.

```json
{
  "gameType": "texas_holdem",
  "bettingStructure": "no_limit",
  "smallBlind": 1,
  "bigBlind": 2,
  "maxPlayers": 6,
  "buyIn": 100,
  "autoConsolidate": false
}
```

Other options include `omaha` and `pot_limit`. Seat count is 2–10. Whole chip amounts must satisfy 1 ≤ small blind ≤ big blind ≤ buy-in ≤ 1,000,000. Request-level overrides apply for that request only. A queue ticket keeps a snapshot of its settings.

Quick Seat immediately reserves wallet chips. Confirm the amount with the player before submitting. Generate one UUID per action, keep the same body on retry and connect to the returned table using the [normal socket flow](frontend.md). The server checks occupied public cash tables with equal rules, blinds and seat count, a buy-in within the limits and open capacity. It prefers more seated players, then older tables, then table ID. Private, password-protected, club and tournament play remain separate.

```js
// post sends authenticated JSON and returns the response's data property.
const request = { idempotencyKey: crypto.randomUUID(), preferences: { buyIn: 200 } }
const receipt = await post('/api/matchmaking/quick-seat', request)
```

A successful receipt has `id`, `state: "seated"`, `tableId`, `seatIndex`, `buyIn`, `createdAt` and `sourceTableId` (null for new seats). A replay returns the historical outcome. Check current membership before resuming. Receipts are kept for about 24 hours. Never call wallet buy-in or table join a second time for this seat.

## Waitlists and scheduled games

Status contains `serverTime`, `preferences`, `ticket` and `lastMatch`. The latter two may be null. A player can have one ticket at a time. Use `/queue` with a table ID for a specific waitlist. The table supplies rules and blinds, so specify a compatible buy-in. Omit the ID to express general interest. Omit `startsAt` for immediate play or set it up to seven days ahead. A scheduled request opens a matching window. It guarantees neither an opponent nor a start time.

1. Display `ticket.ticketId`, `state`, `tableId` (possibly null), `preferences`, `startsAt` and `expiresAt`. A future request is `scheduled`. When `waiting`, `position` is one-based within the table or identical preference group. Otherwise position is null. Eligible requests are ordered by start time, then arrival.
2. Waiting ends 30 minutes after the requested start. Two compatible general requests with the same buy-in can open a shared public table if no seat is available and creation is enabled. Each player still chooses whether to join.
3. A ticket can be `offered` in the initial response. Show a countdown using server time. Capacity is held for at most 60 seconds, bounded by the original expiry. Use `/accept` with the ticket ID to fund it once. Reuse that ID on retry. The table and wallet recheck eligibility. Cancellation or expiry releases capacity without moving chips.
4. Use `seats.available` and `waitingList` in the lobby. Physical seat views alone cannot determine who has priority. Ordinary joins and socket reservations can receive `SEAT_HELD`.

Listen for `matchmaking_changed` on the notification socket and refresh status. Inbox kinds are `seat_offered`, `offer_expired` and `table_move`, with the table ID in `ref`. Table notification preferences and quiet hours apply. Refresh periodically while waiting and recheck after an alert, since a ticket may already have expired. A silent refresh conveys no permission to fund a seat.

With `inApp.tables: false`, the server suppresses new stored offers. Existing inbox items remain. Handle a silent `matchmaking_changed` frame with `kind: "refresh"` by reading status again.

## Check the live seat

`GET /api/matchmaking` reports `currentSeat` for the latest match destination, or null without a destination. Pass `?tableId=<uuid>` to inspect one specific public cash table, including an ordinary join. This read is private to the requesting player. Mutations can omit the live fields. Refresh after a change.

```json
{"tableId":"18ddba96-701f-4ca8-9c71-e2b437a39e7b","state":"awaiting_arrival","seatIndex":0,"expiresAt":1893456030000}
```

| `currentSeat.state` | What to do |
| --- | --- |
| `awaiting_arrival` | Open a new destination socket before the 30-second deadline. A prior spectator socket cannot confirm arrival. |
| `seated` | Resume the zero-based seat. A REST-only seat has an idle deadline of 120 seconds, renewed on manual action. Connecting clears it. |
| `disconnected` | Reconnect within 30 seconds after the last table socket disconnects. |
| `absent` | No active funded seat here. Refresh the table and wallet. A repeat leave can return 409. |
| `unknown` | A live read failed. Refresh before offering another buy-in or changing consent. |

`expiresAt` is a Unix millisecond deadline or null when no timer applies. Use `serverTime` for countdowns. Seat index and deadline are null for absent or unknown seats. A specific table query also returns `consolidation.enabled`. An ordinary join starts false. Null means no active seat or no reliable read. Check `currentSeat.state` first.

`lastMatch` records the original result for retry safety. It can remain `seated` after a missed move has released the seat and returned the stack. Never buy in based on that receipt alone. A reservation increases `wallet.frozen` while the raw wallet balance still includes those chips. Use `GET /api/wallet/balance` for spendable `balance` and `pending`.

## Optional consolidation

Keep consent off by default. `autoConsolidate` applies to new matched seats. Use `/consolidation` to change consent on a current funded seat. Only a lone connected player between hands with no seat reservations can move. After roughly ten seconds the service looks for an occupied table with the same game, betting structure, blinds, seat count, buy-in range and time bank. It rechecks consent, session, stack and hold before releasing the original seat. The destination uses that stack only after settlement succeeds.

Handle `player_stood_up` and `table_moved` on the original socket. The move payload has `sourceTableId`, `tableId` and `seatIndex`. Open a new connection promptly to the destination and request state. The player stays out of play until connected and the ordinary disconnect timeout can cash out the seat. If an event is missed, read `lastMatch` and refresh both tables and wallet. A cancelled attempt leaves the original seat intact. A confirmed rejection after settlement leaves those chips in the wallet.

## Errors and recovery

| Response | Client action |
| --- | --- |
| 400 `INVALID_MATCH_INPUT` | Check the named field, integer amounts and schedule. |
| 404 `NO_MATCH` | Offer to queue or change the settings. |
| 409 `MATCH_CONFLICT`, `SEAT_HELD`, `QUEUE_FULL` | Refresh the ticket and availability. Avoid automatic retries. The queue holds up to 1,000 tickets. |
| 409 `MATCH_PENDING` or lost response | Keep the original key. Refresh status, tables and wallet. Never start another buy-in to resolve an uncertain result. |
| 429 `RATE_LIMIT_EXCEEDED` | Respect Retry-After. Reads and writes have separate limits of 60 and 30 per player per fixed minute. |
| 503 `MAINTENANCE` or `FINANCIAL_FREEZE` | Follow [launch status](phase-7a.md) and pause funding. |

`lastMatch.state` may be `pending`, `unknown` after a minute without confirmation, `seated`, `cancelled` or `failed`. A later table update can confirm an uncertain seat. Escalate unresolved wallet discrepancies with the receipt ID and table IDs. Never send staff a bearer token.

## Deployment and verification

The existing lobby Durable Object owns preferences, tickets, limits and claim receipts in SQLite. Tables still own physical seats and wallet journals. There is no D1 migration or new binding. The release tests exercise matching, last-seat races, priority, expiry, scheduled pairing, settlement and reconnection on local and staging hosts only. During rollback, pause new matching, let outstanding offers lapse and reconcile any pending moves before reopening joins. Retain lobby storage.
