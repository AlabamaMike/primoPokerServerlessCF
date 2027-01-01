# Primo Poker frontend integration

[Phase 8F capacity and hosting costs](phase-8f.md) covers compact state synchronization, the staging workload, spending controls and per-player economics.

[Phase 8E.1 integration changes](phase-8e1.md) covers live seat checks, password prompts, viewer permissions and stable registration and reward errors.

[Phase 8D community games](phase-8d.md) covers invitation tickets, home games, time zones, club competitions and spectator briefings.

[Phase 8E reward points](phase-8e.md) covers the catalog, premium cosmetics, ticket entry, refunds and administrator controls.

[Phase 8C acquisition](phase-8c.md) covers referral links, campaign setup, onboarding rewards and ledger reconciliation.

[Phase 8B game fairness](phase-8b.md) covers live hand receipts, the independent verifier, disputes and staff investigation.

[Phase 7F public launch preparation](phase-7f.md) covers the launch review and nine frontend observations, including seat arrival, consent and lobby filtering.

[Phase 7E competitive rankings and seasons](phase-7e.md) covers cash and tournament ratings, privacy, qualification and final standings.

[Phase 7D engagement and player retention](phase-7d.md) covers private activity, weekly goals and optional inbox recaps.

[Phase 7C cash matchmaking](phase-7c.md) covers Quick Seat, waitlists, scheduled games and opt-in consolidation.

[Phase 7B analytics and beta operations](phase-7b.md) covers authenticated feedback, admin reporting, cost scenarios and operational alerts.

[Phase 7A.1 frontend fixes](phase-7a1.md) maps the 16 acceptance findings to API and socket changes.

[Phase 7A launch controls](phase-7a.md) covers invitations, feature flags, service status, maintenance and settlement.
[Phase 6D challenges and rewards](phase-6d.md) covers daily, weekly and seasonal goals, titles and avatar frames.

[Phase 6C hand replay](phase-6c.md) covers personal cards, decision history and equity.

[Phase 6B advanced player statistics](phase-6b.md) covers private position, aggression and performance reports.

[Phase 5D progression and badges](phase-5d.md) covers private XP, milestones and the optional profile showcase.

[Phase 5C leagues and recurring tournaments](phase-5c.md) covers templates, calendars, points and season controls.

[Phase 5B.1 integration changes](phase-5b1.md) cover silent updates, browser errors, seat watches and API validation.

[Phase 5B private clubs and home games](phase-5b.md) covers the player API, game access, notifications and staff console.

[Production health](https://primo-poker-server.alabamamike.workers.dev/api/health) and [staging health](https://primo-poker-server-staging.alabamamike.workers.dev/api/health) expose the deployed bundle digest prefix in `data.version`. Check the host the browser calls.

Use JSON and read successful responses from `data`. Send `Authorization: Bearer <accessToken>` for authenticated calls. On 401 refresh the token or sign in again. The server also checks whether the session is active. Reload these lists after making changes. Production checks were read-only. The full multiplayer, social and wallet flows used synthetic staging accounts.

## Account setup

Usernames are 3–20 characters and allow letters, digits, underscores and hyphens. Reserved names are unavailable. Account names and emails are unique without regard to case. Invalid fields return 400 and conflicts return 409. Registration and the signed-in player response include `createdAt`. Login returns the same 401 for an unknown account and a wrong password.

## Table discovery

Show a password prompt only when `config.requiresPassword` is true in a create response, table read or table socket snapshot. Private visibility alone does not require a password. For `communityId` and `clubId` rooms check membership. The password itself is never returned.

| Request | Client use |
| --- | --- |
| `GET /api/tables` | Render the public array. Each entry includes `id`, `name`, `gameType`, `stakes.smallBlind`, `stakes.bigBlind`, `minBuyIn`, `maxBuyIn`, `playerCount`, `maxPlayers`, and `isActive`. |
| `GET /api/lobby/tables?stakes=low&seats_available=1-9&game_type=texas_holdem&sort=players_desc&limit=25` | Read `data.tables` with `seats.total`, `occupied`, and `available`. Pass `data.pagination.cursor` on the next request while `hasMore` is true. Reset pagination when filters change. |
| `GET /api/tables/<id>` | Resync a known table. An unknown ID returns 404. The older `GET /api/tables?tableId=<id>` lookup still works. |
| `POST /api/tables/<id>/join` | Authenticate and supply `{"buyIn":100}`. Include `password` for password-protected tables. A missing or incorrect password returns 403. |

Read `bettingStructure` on each lobby row. Older listings may return `null` until the table republishes. In that case, read `GET /api/tables/{id}` before showing a limit.

Use `low` for big blinds up to 2, `medium` up to 10, and `high` above 10. Exact stakes such as `1/2` also work. Sort by `players`, `stakes`, `avgPot` or `handsPerHour` with `_asc` or `_desc`. The default order is newest creation first, with table ID breaking ties. Limits default to 50 and cap at 100. Use `cursor`, zero-based `offset` or one-based `page` in that order of precedence.

`gameType`, `minStakes` and `maxStakes` (inclusive big blinds), `hasSeats=true` (open) or `false` (full), and `search` (case-insensitive name substring) can be combined. Table statistics report average pot in chips, hands completed in the last hour and average players reaching the flop per completed hand. The waitlist field remains a placeholder. A wrong password returns 403 with `error.message` equal to `Invalid table password`.

Empty public tables remain discoverable for 24 hours after the last activity. Older tables can appear after a state read if recently active, or when players resume play. The directory does not scan existing table storage. Private tables require the ID to find them. Set a password as well to restrict joining. Keep join-by-ID available. Keep the last good list during network errors.

## Profiles

- `GET /api/players/me` provides the account identity. Use authenticated `GET /api/profiles/me` for the editable profile. Before setup, the profile uses the username, an empty bio and `isPublic: false`.
- `PUT /api/profiles/me` creates or updates the signed-in player's profile. Omitted fields retain their values. For example, send `{"displayName":"RiverAce","bio":"Heads-up player","countryCode":"US","isPublic":true}`. Display names accept 3–20 letters, digits, spaces, underscores or hyphens. Read validation details under `error.fields`. Bios accept up to 500 characters. Use an assigned uppercase ISO 3166-1 alpha-2 `countryCode` and an HTTP or HTTPS URL for `avatarUrl`. Send `null` or `""` for either field to remove it. Cleared fields are omitted from reads. Reserved codes such as `ZZ` return 400. File upload is unavailable.
- `GET /api/profiles?search=river&limit=20&offset=0` returns public profiles as an array. Search matches display names without regard to case. Use `playerId` for invitations. Names need not be unique.
- `GET /api/profiles/<playerId>` returns 404 `PROFILE_NOT_FOUND` for private, deleted or missing profiles. Both single-profile GETs now return fields under `data` only.
- Authenticated `DELETE /api/profiles/me` returns 204 without a response body and removes the profile from discovery. The player account and wallet remain.

## Friends

All friend routes require an access token. Refresh both lists after a change.

| Action | Request | Result |
| --- | --- | --- |
| Send | `POST /api/friends/request` with `{"receiverId":"<playerId>"}` | 201 with `data.id` for the pending request |
| Incoming | `GET /api/friends/requests` | `data.requests[]` with `friendshipId` and sender `userId` |
| Outgoing | `GET /api/friends/requests/sent` | `data.requests[]` contains the recipient. Aliases include `/sent` and `/outgoing` under `/api/friends`. |
| Withdraw | `DELETE /api/friends/<friendshipId>` | The sender receives `data.outcome` equal to `withdrawn` on cancellation or `removed` for an accepted friendship. Recipients use reject or decline. |
| Respond | `POST /api/friends/<friendshipId>/accept` or `/reject` (also `/decline`) with `{}` | Only the recipient can respond. A rejected invitation can be sent again with a new ID. |
| List | `GET /api/friends` | `data.friends[]` includes `userId`, `username` and `friendshipId`. Read `displayName` for the public profile name with a username fallback. |
| Remove | `DELETE /api/friends/<userId>` | Also accepts `friendshipId`. An unknown or unrelated ID returns 404. |

Self-invites and malformed requests return 400. Blocked invitations return 403. Unknown players, stale invitations and invitations belonging to another recipient return 404. A pending invitation in either direction or an existing friendship returns 409 with `FRIENDSHIP_CONFLICT`. Check incoming requests before inviting again.

`isOnline` means a player has an authenticated table or notification socket. Keep a notification socket in the lobby and refresh friends on reconnect. HTTP alone does not establish presence. Multiple tables count independently. Refresh the list for changes.

- `GET /api/players/search?q=river` searches usernames and public display names. Read `data.players`. One character is enough. A block hides both parties from each other in this search.
- `POST /api/blocks` with `{"blockedId":"<playerId>"}` removes the friendship or pending request and prevents new invites. Use `GET /api/blocks` to list and `DELETE /api/blocks/<playerId>` to unblock.
- `POST /api/notes` with `{"subjectId":"<playerId>","note":"..."}` creates or updates a private note of up to 1,000 characters. Longer notes return 400 with `error.code` set to `NOTE_TOO_LONG`, `field` set to `note` and `limit` equal to 1000. List with `GET /api/notes` and search with `GET /api/notes/search?q=...`. Read, edit or remove via `GET`, `PUT` or `DELETE` on `/api/notes/<subjectId>`.

## Statistics and wallets

Read authenticated `GET /api/players/me/statistics` or `/api/players/<playerId>/statistics`. `data.statistics[0]` includes hands played and won, net `winnings` in chips, `winRate` in big blinds per 100 hands and `roi` as percent net return on committed chips. New players start at zero. Data starts with hands completed after this upgrade. Private profiles are visible only to their owner and administrators. `GET /api/leaderboards` ranks public profiles with recorded hands. Choose `sortBy=winnings|handsPlayed|winRate|roi`, `sortOrder=asc|desc`, `limit` and `offset`. Both endpoints accept `period=all_time|daily|weekly|monthly|yearly` for UTC calendar periods. Weeks start Monday.

`winRate` and `bigBlindsPer100` measure net profit in big blinds per 100 hands. `winRateUnit` is `BB/100`. A player with 4 wins in 11 hands has `handsWonPercent` of 36.36 and can still have a negative `winRate` when losses exceed wins.

The wallet allows 60 reads per player per minute. Use bearer tokens without cookies. Preflights require no authentication. Read `GET /api/players/me` for spendable `chipCount`. The raw wallet balance includes reserved funds. Use whole chips for wallet operations. Deposit replays with the same `idempotencyKey` or `Idempotency-Key` header return the original transaction. Reusing a key for a different deposit returns 409. A daily deposit over 50,000 chips returns 400. On 429 wait for `Retry-After` seconds before retrying.

## Two-player flow

1. Each user signs in and calls `POST /api/tables/<id>/join` with a valid buy-in. In the staging test each player joined with 100 chips at 1/2 blinds.
2. Open each player's authenticated WebSocket after that player's join. Player one was already connected when player two joined. The second join started the hand automatically. Both players received private cards. Skip the stand-up and re-seat workaround for this flow.
3. Read the pot from `table_state_update.payload.gameState.pot`. A player's `currentBet` resets on each street. Summing current bets loses earlier contributions.
4. Show results from `hand_complete.payload.winners`, an array of `{playerId, amount}`. Use the next authoritative stack values. Adding the award again in the client would double-count it.

## Cash game integration

The table owns each buy-in and cash-out. Call the join route once with a whole-chip buy-in. It reserves spendable wallet chips and seats the player. A player joining during a hand waits for the next deal. A duplicate join returns 409. Read `GET /api/wallet/balance` for spendable `balance` and reserved `pending`. Connect the authenticated WebSocket after joining.

Send `all_in` to put in the remaining stack. A short `call` automatically uses the remaining stack. Bet and raise amounts are additional chips. `gameState.minRaise` is the minimum full raise increment. `gameState.deadline` is the current turn deadline in milliseconds since the Unix epoch. Set `timeBank` in seconds per action (1–120, default 30). Reconnecting preserves the deadline. On expiry the server checks when free and otherwise folds. An insufficient all-in raise does not reopen betting for a player who already acted until the cumulative increase reaches a full raise.

Read `gameState.pots` for the contribution layers and eligible player IDs. `hand_complete` includes `gameId`, `communityCards`, `pots[].awards` and aggregate `winners`. At a contested showdown `hand_complete.payload.showdown` lists `{playerId,cards}` for live hands. Folded cards remain private. A fold win has an empty showdown. `refunds` lists unmatched chips returned separately at showdown. With 90 left facing 310 send `call`. A raise of the exact remaining 90 also acts as a call. Skip action prompts for seats marked `waiting`. Odd chips go clockwise starting left of the button. Use the server's stack values and deduplicate events by game ID.

Authenticated observers can watch public, unprotected tables. A busted seat becomes an observer and can still send `request_state_sync`. A second tab does not evict the first. The reconnect grace period starts after the last player socket closes.

A cash seat funded through REST before the first socket has a 120-second idle deadline. Manual actions renew it. A connected seat has no idle deadline. Missed consolidation arrivals and last-socket disconnects have a separate 30-second grace period. Expiry can settle a seat automatically, so a subsequent leave may return 409. Check [current seat and wallet state](phase-7c.md#check-the-live-seat) before another buy-in.

For a disconnect, reopen the socket within 30 seconds with the same account and table ID. Do not buy in again. The server sends a fresh state and that player's private cards. After grace, an active player folds and their uncommitted stack returns to the wallet. An all-in seat remains eligible through settlement. A REST-only seat with no socket expires after two minutes without a player action.

Call authenticated `POST /api/tables/<id>/leave` once. `pending: true` means an all-in hand is still settling. Otherwise `cashedOut` gives the server-calculated return. A busted seat closes automatically. A socket `stand_up` after the hand returns the stack and allows the player to remain as a spectator. The legacy wallet buy-in and cash-out endpoints delegate to the same join and leave operations. Pick one route per operation. Client-provided payout amounts have no effect.

Cash tables accept `texas_holdem` and `omaha` (High), with `no_limit` or `pot_limit`, whole-chip blinds and no antes. Omaha deals four private cards and uses exactly two with three board cards. The maximum additional bet in pot-limit is the current pot plus twice the amount due. Previously seated play-only stacks stay separate until their players leave. Use a new table for funded games while a legacy table drains.

### Wallet transaction rows

`GET /api/wallet/transactions` returns `data.transactions`. A new row's signed `amount` changes spendable chips. Its `balance` is the spendable amount after that change, equal to `totalBalance - frozenAmount`. For example, reserving 1,000 of 10,000 chips shows amount −1,000, balance 9,000, totalBalance 10,000 and frozenAmount 1,000. At settlement the amount is the chips returned, including any remaining stake. Use `tableId`, `tableName`, `tournament` and `description` to identify the event. Render names as text. Legacy rows without `totalBalance` recorded a gross balance and may lack names.

On a deposit above the daily limit, read `error.code` as `DAILY_DEPOSIT_LIMIT` with `limit` and `resetAt` in UTC epoch milliseconds. A conflicting idempotency key returns `"409"`. Both include `error.message`.

## Scheduled and on-demand tournaments

Create an event with authenticated `POST /api/tournaments`. The creator registers separately to play. Each entrant reserves the buy-in once and keeps the same wallet hold across table changes. There are no fees, rebuys, late entries or early cash-outs.

```json
{
  "name": "Friday tournament",
  "buyIn": 100,
  "maxPlayers": 24,
  "seatsPerTable": 6,
  "minPlayers": 4,
  "prizePercentages": [50, 30, 20],
  "gameType": "texas_holdem",
  "bettingStructure": "no_limit",
  "bigBlind": 2,
  "handsPerLevel": 5,
  "timeBank": 30
}
```

Only `name` and `buyIn` are required. Default capacity is six entrants and the winner takes the pool. Allow 2–36 entrants, up to four tables, 3–9 seats per table (default nine) and at least two players to start. Use 10–50,000 whole play chips, a big blind from 2 through the buy-in, 1–100 rounds per level, and a 5–120 second clock. Omaha High and pot-limit are available through `omaha` and `pot_limit`. Blinds double between levels up to the prize pool. The small blind is half the big blind rounded down.

- Omit `startsAt` to start when full. The creator can start a partial field once it reaches `minPlayers`. Unstarted events expire after 30 minutes and refund all entries.
- For a scheduled event, add `startsAt` as an ISO 8601 date and time with a UTC offset or Z up to 30 days ahead. Responses use Unix milliseconds. A full scheduled field waits until the advertised start. The alarm starts play at the deadline if the minimum is met and refunds everyone otherwise. Pausing new registrations leaves this deadline in place.
- Supply positive whole percentages in descending or equal order totaling 100. Set `minPlayers` at least as high as the number of prizes. The server rounds each prize down and adds leftover chips to first place. Simultaneous eliminations rank by stack at the beginning of the round. Equal stacks share the affected prizes with odd chips going in initial seat order. Read `finishes[].place` and `finishes[].prize` for actual awards.

### Registration

When a scheduled event is full, `waitlistOpen` also requires a queue shorter than the field capacity. List public events with `GET /api/tournaments?status=registering&limit=20&offset=0`. Read current state with `GET /api/tournaments/{id}`. Cash lobby results exclude tournament tables. All operations below use the same event URL plus the indicated suffix and require authentication. Send an empty JSON object on POST unless a body is specified.

| Method and suffix | Effect |
| --- | --- |
| GET `/registrations` | Entrants, your `registeredMe` flag and one-based `waitlistPosition` (zero when absent). Only the creator receives the queued IDs. |
| POST `/register` | Reserve the buy-in using the signed-in player. Duplicate entry, pause or a full or closed field returns 409. |
| POST `/waitlist` | Join a full scheduled event's queue. Obtain consent for automatic buy-in on promotion. No funds are held until a vacancy opens. Insufficient funds skip the entrant. Queue capacity equals field capacity. |
| POST `/unregister` | Withdraw a queued or registered entry before the start. Release any hold. |
| POST `/pause` or `/resume` | Creator pauses or resumes new entries and FIFO promotions. Withdrawals remain available. |
| POST `/remove` | Creator removes a registration or waitlist entry with `{"playerId":"<uuid>"}`. Release any hold. |
| POST `/start` | Creator starts an eligible on-demand event. |
| POST `/cancel` | Creator cancels before play and refunds the field. |

### Table routing

Use the same `tableId` for the entire tournament. Resolve a player's current `tableNumber` from `tables[].playerIds`, then read `GET /api/tables/{id}?table=2` for the second table. The selection is the one-based position in the current list of tables. Cash spectators may select one. A cash switch to two returns `INVALID_TABLE_NUMBER`. Spectators default to table one. Add `&table=2` to the socket URL or send `{"type":"spectate_table","payload":{"tableNumber":2}}`. Read `spectator_joined.payload.tableState` and discard cached snapshots for the old board. A missing board on switch returns `INVALID_TABLE_NUMBER`. A closed board falls back to one. Spectators receive public state only. Spectator chat is disabled during a live cash hand or running tournament (`SPECTATOR_CHAT_DISABLED`). Each player's existing socket follows their assignment, including moves to the final table. Request a state sync on reconnect. The action endpoint chooses the player's table from their authenticated identity. A disconnected player continues posting blinds. The clock checks when free and folds when facing a bet.

Eliminations appear before the next deal. During the delay between rounds the old table numbers may still be visible. Refresh assignments after each round and on a table 404. A retired table number returns 404 after consolidation.

Use `creatorUsername` for the host. `registrationOpen` means a direct seat is available. `waitlistOpen` means a full scheduled event accepts more names. Both flags describe the event. Check the player's `registeredMe` and `waitlistPosition` separately. A paused, full or ineligible queue can return 409 “Waitlist unavailable”.

Only the moved player receives `tournament_moved`. Only the eliminated player receives `tournament_eliminated` for places below first. The `tournament_moved` payload includes `eventId`, `round`, `fromTable`, `toTable` and `stateVersion`. The player's `tournament_eliminated` includes `eventId`, `round`, `tableNumber`, `playerId`, `place`, `prize` and `stateVersion`. On reconnect read the event's current assignments and finishes. Equal starting stacks eliminated in the same round share the affected prize slots. Display the supplied ranks.

Each table deals independently. All tables finish the round before balancing, consolidation and the next deal. The live `handNumber` counts rounds. Multi-table history identifies each hand by `gameId`, `round` and `tableNumber` with a tournament-wide completion sequence in `handNumber`. History retains up to 40 actions per multi-table hand and reports any truncation.

Keep using `entrants` for player IDs. Use `entrantDetails[]` for `{id, username}` and `finishes[].username` for ranked results. On `/registrations`, the creator also receives `waitlistDetails[]` in the same order as the `waitlist` ID array. Other users can see their own position and the queue count.

Track `status`, `entrants`, `eliminated`, `level`, `prizePool` and `winnerId` on the tournament or in the table state's `tournament` field. Status moves from `registering` to `running`, then `settling` and `completed`. A cancelled event reports `cancelled`. Refresh the wallet after `tournament_complete`. A temporary wallet error can delay settlement. Read the tournament and wallet again before retrying a request.

## Hand history and statistics

- Authenticated `GET /api/players/me/hands?limit=20&offset=0` returns completed hands dealt to the signed-in player in `data.history[]`, newest first. Combine `format=cash` or `format=tournament` with `gameType=texas_holdem` or `gameType=omaha` and `tableId` (1–96 letters, digits, underscores or hyphens). Filters apply before pagination. Unknown, repeated and unsupported history parameters return 400. Both history and event listings support limits of 1–50. Use `data.pagination.hasMore` and `nextOffset`.
- `GET /api/games/{gameId}/history` returns the matching hand in `data.history[0]`. A malformed game ID returns 400 with `Invalid activity query`. Nonparticipants, expired hands and valid but unknown game UUIDs receive 404. Use the hand's `gameId` from `hand_complete`, not the table ID.
- History covers the most recent 90 days starting at rollout. A record includes the board, blinds, contributions, awards, returned chips, pots and public showdown. Unrevealed cards and deck contents are never stored in this history. Actions report additional chips committed, betting street and whether the action was automatic. `truncated` is true when a hand exceeds 128 recorded actions. Settlement totals always include every action.
- Use `gameType=cash|tournament|sit_n_go|all` on the existing statistics and leaderboard endpoints. Both tournament filters include single-table and multi-table events. Only first place counts toward `tournamentsWon`. `winnings` is net chips from completed hands. `tournamentPrizes` is the gross payout at event completion. Do not add these two figures together.
- `vpip` and `pfr` are percentages of `trackedHands` with a voluntary pre-flop payment or pre-flop raise respectively. Forced blinds are excluded. `showdowns` and `showdownWins` count revealed hands and those receiving a pot award. Older cash totals remain available. New detail fields begin at rollout.

### Hand history fields

| Field | Meaning |
| --- | --- |
| `gameId`, `tableId`, `tableName` | Hand UUID and parent cash table or event identity |
| `gameType`, `format`, `completedAt` | Poker variant, cash or tournament, completion time in Unix milliseconds |
| `handNumber`, `round`, `tableNumber` | Completion sequence. Round and one-based table number apply to multi-table events. |
| `players[]` | Dealt seats in ascending zero-based `seat` order with `id`, `username`, `paid` after uncalled returns, and `award` from pots. Use `award - paid` for the net stack change. |
| `dealerId`, `smallBlindId`, `bigBlindId` | Player IDs for the button and blind positions |
| `smallBlind`, `bigBlind` | Nominal stakes at the deal |
| `blindPosts[]` | Actual forced posts in order. Each includes `playerId`, `type` (`small_blind` or `big_blind`) and `amount`. Short stacks may post less. Posts are already included in contributions. |
| `actions[]`, `truncated` | Each action records `playerId`, `phase`, `action`, incremental `chips`, `raised` and `automatic`. The flag indicates an incomplete action list. |
| `communityCards`, `showdown[]` | Board cards and publicly revealed `playerId` and `cards` pairs. Cards have `rank` and `suit`. |
| `pot`, `pots[]`, `winners[]`, `refunds[]` | Total chips awarded, separate layers with amount, eligible IDs and awards, aggregate payouts and uncalled returns. Payouts and returns use `playerId` and `amount`. |

Older records may omit names, seat indices and actual blind posts. The participant API resolves missing usernames from current accounts where possible. Keep an ID fallback. Do not infer missing posts from nominal stakes.

## Monitoring

`GET /api/monitoring/summary` reports aggregate counts and Unix timestamps in milliseconds. The hourly Production poker health workflow checks the production health endpoint, tournament listing, directory freshness and anonymous access denial for history and wallets. It retries twice before reporting failure in GitHub Actions. Run `node apps/poker-server/release/monitor.cjs` for the same read-only check.

A stale tournament has exceeded the registration deadline by five minutes or has had no progress for ten minutes during play or settlement. Inspect table alarms and pending wallet receipts before intervention. Never issue a manual credit in response to a timeout. The table retries the original hold ID. Drain active tournaments before rolling back to a Worker that does not understand tournament seats.

A split means one pot has multiple entries in `awards`. Separate main and side pots can have different winners. Exclude `refunds` from winnings. New wallet rows use a boolean `tournament` and separate `tableName`. Both can be absent from older entries.

## Phase 4C mobile recovery

Connect with the normal player access token and table ID. A table accepts at most four open sockets per player. Keep the refresh token out of URLs. An inactive tab may send the literal text frame `ping` and receive `pong` without waking the table. Handle this frame before JSON parsing. The existing JSON heartbeat still works.

Browser clients should append `&browser=1`. See [browser refusals and session handling](phase-5b1.md) for authentication, table visibility and tournament errors. The fifth connection receives `error` with `payload.code` equal to `CONNECTION_LIMIT` and a `retryAfter` in seconds, then closes with 4008. Close an unused tab first. Other clients get HTTP 429 and `Retry-After`. A final frame may be lost.

Use literal `ping` for automatic `pong`. JSON `heartbeat` counts against the application budget. Table frames carry `payload.stateVersion`. Five chat attempts per socket share the ten-second window. `CHAT_FILTERED` indicates rejected content, `CHAT_RATE_LIMITED` includes `retryAfter` seconds and `CHAT_MUTED` includes `expiresAt` in Unix milliseconds or null. Never echo rejected content.

On resume, request the current state once. Ask for a compact snapshot with this example.

```json
{"type":"request_state_sync","payload":{"compact":true,"knownVersion":42}}
```

A full response carries `tableState`, `currentVersion`, and `syncResult.type` equal to `full`. Compact mode omits the repeated copy under `syncResult.snapshot`. The first sync after opening a socket is always full. A repeat with `compact: true` on that socket and `knownVersion` equal to both the last synced and current revision can return `unchanged` with only the current revision and sync metadata. Use the existing state only when a local snapshot for that table, session and revision still exists. Otherwise omit knownVersion. Keep handling separate private hole cards. Older clients retain the full response.

Include `expectedGameId` and `expectedVersion` in a player_action payload using the latest game and stateVersion. A stale reply looks like `{"type":"error","payload":{"error":"Stale action","code":"RESYNC_REQUIRED","stateVersion":43}}`. On RESYNC_REQUIRED, discard the pending action, sync and prompt again. Never replay a bet silently. A lost response might represent a committed action.

Close code `1001` (Going Away) means an endpoint is leaving. If the user still wants the table open and the session has no refusal, reconnect with jitter and verify identity, table and seat using a fresh private snapshot. Never replay a bet, buy-in or cash-out just because the socket closed before its reply. Reconcile the result first. Stop reconnecting on an intentional exit, a restriction or a revoked session.

A table socket error can produce `4011` with reason `Table transport error` when the connection can still send a frame. A dropped transport may instead report `1006`. In either case reconnect and request a fresh private state before acting. A client-initiated close receives its original code and reason when the handshake completes. Keep intentional exits and policy refusals separate from transport recovery.

Reconnect with jittered backoff starting near 500 ms and capped at 8 s within the 30 s cash grace period. Recheck credentials on close 4003. Stop on revocation or a restriction. Close 1008 can indicate an expired seat or message limit. Each socket permits 60 application messages including at most 10 syncs per 10 seconds. Binary and oversized messages close with 1009. Avoid polling. Refresh REST access tokens normally. Password sign-in is limited to 60 attempts per five-minute network window. Honor HTTP 429 and Retry-After.

Table close 1008 carries “Seat expired”, “Message rate exceeded” or “Sync rate exceeded”. Close 1009 carries “Message too large” for binary or over 8,192 UTF-8 bytes. Close 4003 can indicate session expiry, revocation, an account restriction or lost club access. Notification sockets have their own limits.

Read `error.appealPath` alongside `error.restriction`. It is an API path for a POST request. On `account_restricted` stop reconnecting. After password proof, `POST /api/auth/login` can return 403 with `error.code` equal to `ACCOUNT_RESTRICTED`. The notice payload and login error both contain `restriction.type` (`ban` or `suspension`), `restriction.expiresAt` (Unix milliseconds or null) and `appealPath`. No tokens are issued. A generic 401 alone does not establish a restriction. Offer sign-in or appeal when the last frame was missed.

## Phase 4D player support and security

Use JSON under /api, the normal success/data or error envelope, and a player bearer token unless stated otherwise. Do not send credentials in URLs, ticket text or client analytics. The staff console is a separate origin.

| Method and path | Request and result |
| --- | --- |
| POST /cases | Send kind (support, report or appeal), subject (3–120), message (1–2,000), optional game UUID and target player UUID. A report requires a different player. Returns id, revision and state. Ten new cases per rolling day. |
| GET /cases | Own cases only. Use limit (1–100, default 20), offset and optional id. Read the `data` array and sibling `pagination` with limit, offset, hasMore and nullable nextOffset. |
| GET /cases/{id} | Case details and chronological public events, including replies and resolution. |
| POST /cases/{id} | Send current revision, action (reply or reopen) and message. On 409 reload first. Reopen applies to resolved cases only. |
| POST /account/appeal | Without bearer, put username or email in `username` and send password with subject and message. Retain the returned id. Send the same credentials plus id to read that appeal or add revision and message to reply. No login session is created. |
| GET /account/notifications | Signed-in player preferences under data. Both support and tournaments default to false. |
| POST /account/notifications | Send both booleans, e.g. `{"support":true,"tournaments":false}`. Returns the saved preferences. Verify the current email first (409). |
| GET /account/sessions | Session rows include current, device and browser. Unknown covers legacy and unrecognized clients. Account flags include emailVerified, recoveryKeySet, emailAvailable and emailRestricted. Staging requires an approved test mailbox even when mail is enabled. |
| POST /account/revoke | Send sessionId as a UUID, others or all. Revocation affects refresh and access tokens and the next authenticated socket input. |
| POST /account/recovery-key | Send current password. Show recoveryKey once for secure offline storage. Issuance replaces any previous key. |
| POST /account/verify | Send current password to request a verification code. Disable email controls when emailAvailable is false. |
| POST /account/confirm | Send code to verify the current address. |
| POST /account/forgot | Without bearer, send email. When enabled, the same accepted response covers unknown or unverified accounts. |
| POST /account/reset | Without bearer, send code (email code or offline recovery key) and a new strong password. All sessions and recovery codes are invalidated on success. Sign in again and issue a new recovery key. |

For example, send `{"kind":"report","target":"<player UUID>","game":"<game UUID>","subject":"Chat","message":"Please review"}`. A successful creation returns `{"success":true,"data":{"id":"<case UUID>","revision":1,"state":"open"}}`. The reporter sees the submitted target on subsequent reads. Internal staff notes and investigations stay private. Ten new cases per rolling 24 hours are allowed. On 429 `DAILY_CASE_LIMIT` wait `Retry-After` seconds.

Verification, reset and recovery values contain 48 lowercase hexadecimal characters. Emailed codes expire in 15 minutes. Registration and reset require 8–128 characters, uppercase and lowercase letters, a digit and a character from `!@#$%^&*(),.?":{}|<>`. Hyphens and underscores alone do not qualify. Avoid `password`, `12345678`, `qwerty` and `admin` anywhere, ignoring case. Check `error.field` and `code` for `PASSWORD_POLICY`, `INVALID_PREFERENCES`, `INVALID_CODE_FORMAT` or `INVALID_OR_EXPIRED_CODE`. Existing passwords still work for sign-in.

Tournament email reminders are account-wide and opt-in. The ten-minute job looks for unpaused events the player registered for starting within 15 minutes. Timing is approximate. In-app delivery has separate controls.

### Email preferences

Offer separate, initially unchecked controls for public staff updates and scheduled tournament reminders. Fetch preferences again after any change to the account address. Security and verification mail is independent of these controls. Codes expire after 15 minutes. Wait at least 60 seconds before requesting another code. Keep forgot-password confirmation text identical for all addresses. After a reset, sign in again. See [the sender guide](email.md) for timings and delivery limits.

## Phase 5A notifications

Use the [inbox and live notification contract](phase-5a.md) to keep one player connection open across lobby and table views. It works independently of table sockets. Treat presence as transient, refresh inbox data on reconnect, and render all notice text as plain text.
