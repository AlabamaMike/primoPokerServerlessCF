# Primo Poker frontend integration

[Production health](https://primo-poker-server.alabamamike.workers.dev/api/health) and [staging health](https://primo-poker-server-staging.alabamamike.workers.dev/api/health) expose the deployed bundle digest prefix in `data.version`. Check the host the browser calls.

Use JSON and read successful responses from `data`. Send `Authorization: Bearer <accessToken>` for authenticated calls. On 401 refresh the token or sign in again. The server also checks whether the session is active. Reload these lists after making changes. Production checks were read-only. The full multiplayer, social and wallet flows used synthetic staging accounts.

## Account setup

Usernames are 3–20 characters and allow letters, digits, underscores and hyphens. Reserved names are unavailable. Account names and emails are unique without regard to case. Invalid fields return 400 and conflicts return 409. Registration and the signed-in player response include `createdAt`. Login returns the same 401 for an unknown account and a wrong password.

## Table discovery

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
- `PUT /api/profiles/me` creates or updates the signed-in player's profile. Omitted fields retain their values. For example, send `{"displayName":"RiverAce","bio":"Heads-up player","countryCode":"US","isPublic":true}`. Display names accept 3–20 letters, digits, spaces, underscores or hyphens. Read validation details under `error.fields`. Bios accept up to 500 characters. Country codes use two uppercase letters. Use an HTTP or HTTPS URL for `avatarUrl`. File upload is unavailable.
- `GET /api/profiles?search=river&limit=20&offset=0` returns public profiles as an array. Search matches display names without regard to case. Use `playerId` for invitations. Names need not be unique.
- `GET /api/profiles/<playerId>` returns 404 for private, deleted or missing profiles. Both single-profile GETs now return fields under `data` only.
- Authenticated `DELETE /api/profiles/me` returns 204 without a response body and removes the profile from discovery. The player account and wallet remain.

## Friends

All friend routes require an access token. Refresh both lists after a change.

| Action | Request | Result |
| --- | --- | --- |
| Send | `POST /api/friends/request` with `{"receiverId":"<playerId>"}` | 201 with `data.id` for the pending request |
| Incoming | `GET /api/friends/requests` | `data.requests[]` with `friendshipId` and sender `userId` |
| Outgoing | `GET /api/friends/requests/sent` | `data.requests[]` contains the recipient. Aliases include `/sent` and `/outgoing` under `/api/friends`. |
| Withdraw | `DELETE /api/friends/<friendshipId>` | The sender can cancel a pending request. Recipients use reject or decline. |
| Respond | `POST /api/friends/<friendshipId>/accept` or `/reject` (also `/decline`) with `{}` | Only the recipient can respond. A rejected invitation can be sent again with a new ID. |
| List | `GET /api/friends` | `data.friends[]` includes `userId`, `username` and `friendshipId`. The display name here uses the account username. |
| Remove | `DELETE /api/friends/<userId>` | Also accepts `friendshipId`. An unknown or unrelated ID returns 404. |

Self-invites and malformed requests return 400. Blocked invitations return 403. Unknown players, stale invitations and invitations belonging to another recipient return 404. A pending invitation in either direction or an existing friendship returns 409. Check incoming requests before inviting again.

`isOnline` means a player has an authenticated table socket. Multiple tables count independently. Refresh the list for changes.

- `GET /api/players/search?q=river` searches usernames and public display names. Read `data.players`. One character is enough. A block hides both parties from each other in this search.
- `POST /api/blocks` with `{"blockedId":"<playerId>"}` removes the friendship or pending request and prevents new invites. Use `GET /api/blocks` to list and `DELETE /api/blocks/<playerId>` to unblock.
- `POST /api/notes` with `{"subjectId":"<playerId>","note":"..."}` creates or updates a private note of up to 1,000 characters. Longer notes return 400. List with `GET /api/notes` and search with `GET /api/notes/search?q=...`. Read, edit or remove via `GET`, `PUT` or `DELETE` on `/api/notes/<subjectId>`.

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

For a disconnect, reopen the socket within 30 seconds with the same account and table ID. Do not buy in again. The server sends a fresh state and that player's private cards. After grace, an active player folds and their uncommitted stack returns to the wallet. An all-in seat remains eligible through settlement. A REST-only seat with no socket expires after two minutes without a player action.

Call authenticated `POST /api/tables/<id>/leave` once. `pending: true` means an all-in hand is still settling. Otherwise `cashedOut` gives the server-calculated return. A busted seat closes automatically. A socket `stand_up` after the hand returns the stack and allows the player to remain as a spectator. The legacy wallet buy-in and cash-out endpoints delegate to the same join and leave operations. Pick one route per operation. Client-provided payout amounts have no effect.

Cash tables accept `texas_holdem` and `omaha` (High), with `no_limit` or `pot_limit`, whole-chip blinds and no antes. Omaha deals four private cards and uses exactly two with three board cards. The maximum additional bet in pot-limit is the current pot plus twice the amount due. Previously seated play-only stacks stay separate until their players leave. Use a new table for funded games while a legacy table drains.
