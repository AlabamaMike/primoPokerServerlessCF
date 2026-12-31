# Phase 8D | Community games

Use the player origin and bearer token. The routes below are relative to `/api/community`. Responses put results under `data`. Discard private data on logout or account changes. No administrator credentials are involved.

## Player dashboard

`GET /api/community?offset=0` returns `groups`, `games`, `offset` and `hasMore`. Increase the offset by 50 while more results are available. The groups and games lists each return up to 50 rows per page. Use IDs to merge pages. Times are UTC milliseconds. A group with a null `accepted` is an invitation. A game with `canRespond` is a challenge awaiting your club's decision.

Game fields include `id`, `series`, `organizer`, `circle` (group ID), `home` and `away` (club IDs), club names, `settings`, `starts`, `zone`, `state`, `revision`, `canManage`, `canRespond` and `summary`. Use `GET /games/{id}` to refresh one event. Before opening, the summary is null. The live summary includes occupancy and hand number. Use the actual table and tournament endpoints for authoritative state.

## Friend groups and invitations

1. Create a group with `POST /groups` and `{"name":"Thursday friends"}`. Save the returned `id`. One player can own up to ten active groups.
2. Send `POST /groups/{id}/invite` with `{"playerIds":["<friend UUID>"],"role":"player"}`. The owner can invite 1–20 distinct accepted friends per call. A group holds 50 people including the owner and pending guests. One ineligible ID rejects the batch. The default role is `player`. A `viewer` can watch and cannot reserve or buy a seat. Invite viewers in a separate call.
3. The sender receives `invitations` with `player` and `ticket`. Recipients get their own ticket on the dashboard. Submit `{"ticket":"<UUID>"}` to `POST /groups/{id}/accept` or `/decline`. Tickets are bound to one account and one invitation. Keep them out of URLs and logs.
4. `GET /groups/{id}` returns the roster to accepted members. Only the owner sees pending guests and other people's tickets. Use the same ticket body with `/leave` as a member or `/revoke` as the owner. Revocation removes pending or active access. A new invite has a different ticket. To change roles, revoke and re-invite.
5. Blocking between the owner and a guest removes membership in either direction. Unblocking does not restore it. A block between guests hides roster entries and direct invitations. Shared games still show the seats needed to play. Membership changes prompt a room refresh. If `synchronized` is false, access is checked again on the next table input. A departing funded seat follows the ordinary safe exit and settlement rules.
6. Close open cash games before the owner sends `POST /groups/{id}/archive` with `{}`. Archival removes membership and makes the group's calendar inaccessible.

## Home games and recurring poker nights

Send `POST /nights` as the group owner. Omit `schedule` for an immediate game. The following example schedules three nights across a US daylight-saving change. Choose dates in the future.

```json
{
  "groupId": "<group UUID>",
  "name": "Friday home game",
  "gameType": "texas_holdem",
  "bettingStructure": "no_limit",
  "maxPlayers": 6,
  "minBuyIn": 100,
  "maxBuyIn": 500,
  "bigBlind": 2,
  "timeBank": 30,
  "schedule": {
    "frequency": "weekly",
    "firstLocal": "2027-03-05T19:00",
    "endsOn": "2027-03-19",
    "timeZone": "America/New_York"
  }
}
```

The example uses the default table settings. Omaha and pot-limit are supported. Choose 2–10 seats, whole-chip limits from 10 to 50,000 and a big blind of at least two within the minimum buy-in. The small blind is half the big blind rounded down. The action clock is 5–120 seconds.

- Choose weekly, biweekly or monthly recurrence in an IANA time zone. Use a local date and time without an offset. The last date is inclusive. Up to 12 occurrences are allowed per request. The first must be within 366 days. Shorter months use their last day. A skipped time moves forward by the gap. A repeated time uses the earlier instant.
- Creation returns `series` and `occurrences` containing `id` and `startsAt`. Each occurrence has its own table ID. Accepted group members see the calendar, including people who join the group later. Creating a series sends one group announcement. There is no per-night RSVP requirement.
- Move one future, unopened night with `POST /games/{id}/move` and `{"revision":1,"firstLocal":"2027-03-06T20:00","timeZone":"America/Chicago"}`. Cancel an unopened occurrence with `POST /games/{id}/cancel` and its current `revision`. Other dates stay unchanged.
- At or after the start, an owner or playing member calls `POST /games/{id}/open` with `{}`. Opening on demand avoids running idle tables. Concurrent callers use the same table ID. Retry an interrupted `opening` with the same request. An authorized viewer can connect once the game is open.
- Join with `POST /api/tables/{tableId}/join` and `{"buyIn":100}`. Leave normally. The owner closes an empty cash table with `POST /api/tables/{tableId}/close` and `{}`. Open nights stay available until closed. No seat or wallet hold is created by an invitation.

## Club competitions

`POST /competitions` accepts an active owner or manager of the host club. Use the club UUID shared by the other club's organizer. Never share a club's private join code. Omit `opponentId` for a competition within one club.

```json
{
  "clubId": "<host UUID>",
  "opponentId": "<opposing club UUID>",
  "tournament": {
    "name": "Weekend cup",
    "maxPlayers": 8,
    "buyIn": 100,
    "bigBlind": 2,
    "minPlayers": 2,
    "handsPerLevel": 5,
    "seatsPerTable": 9,
    "prizePercentages": [70, 30]
  }
}
```

1. The response has one occurrence. A two-club challenge starts as `proposed`. An opposing owner or manager other than the proposer must approve or decline with `POST /games/{id}/approve` or `/decline` and `{"revision":1}`. The host may cancel an unopened challenge. An internal club competition starts as `scheduled`.
2. The host manager opens the approved game with `POST /games/{id}/open` and `{}`. Use the normal `/api/tournaments/{tableId}` registration, withdrawal and management endpoints. The host controls registration. The tournament stays out of public listings. Neither club can archive while it is open.
3. This is a sit-and-go. Registration lasts up to 30 minutes. Two clubs require an even field with half the places for each team. Dual members represent the host. The complete field starts automatically. A short field at expiry is refunded. A single club may start early once the minimum is met. The standard tournament limits and prize rules apply.
4. `entrantDetails[].teamId` records the club represented. A change of side before the start releases that registration. After the deal, teams are fixed and membership loss revokes viewing and control without erasing a funded stack.
5. At completion, `standings` reports each club's entrant count, points and total individual prizes. Each player scores field size plus one minus finishing place. Ties share the same place. Equal totals are tied. Points carry no chip value. The normal tournament engine settles the prize pool once to individual wallets.

Group leave and revoke responses report `data.synchronized` over REST only. A false value means the membership change was saved but some open rooms still need to refresh. Refresh the dashboard. No socket frame carries this flag.

## Spectator integration

Use the [existing table socket](frontend.md) after authenticating. Keep the table ID and selected board for reconnects. Use `spectate_table` with `payload.tableNumber` to switch boards. Request a fresh `request_state_sync` after reconnecting.

An unseated community viewer can also send `{"type":"spectator_briefing","payload":{}}`. The reply has the same type. Its payload contains the selected table number, boards with public stacks, seats, phase and pot, per-club `standings` rows with `{clubId, entrants, points, prizes}` without player names, and up to five recent hands with winner IDs and amounts. It omits cards and the action log. This frame shares the existing sync budget. Live showdown rules remain unchanged.
Use `communityId` to select member access. The table reports `config.isPrivate: true` and `config.requiresPassword: false`. Hide the password prompt. A watch-only member receives an `error` frame for either `reserve_seat` or `join_table` with `{success:false, error:"Watch only", code:"SPECTATOR_ONLY", stateVersion}`.

Spectator chat returns `SPECTATOR_CHAT_DISABLED` during an active cash hand or a running tournament. Messages between cash hands are allowed subject to ordinary moderation. On `community_access_revoked`, discard the cached game. The socket closes with 4003 and reason `Community access revoked`. Clubs retain `Club access revoked`. If the final frame is lost, recheck the session and membership before reconnecting.

## Errors and operations

- HTTP 400 indicates invalid input. Check `error.field`. HTTP 401 requires a fresh session. HTTP 403 indicates insufficient permissions. A private resource may return 404 to an outsider.
- Registration returns 409 `TEAM_FULL` when a side is full. A malformed ticket UUID returns 400 `INVALID_ENTRY`. Community games are ineligible for tickets.
- HTTP 409 indicates a stale revision, expired invitation, unavailable game, limit or ineligible batch. Refresh the dashboard before retrying. Use `{}` for commands without fields. Respect existing maintenance, feature, capacity and rate limits.
- Inbox hints follow social, tables and tournament preferences. The dashboard is authoritative. Do not depend on an inbox item for access.
- Migration `0028_community.sql` adds three tables and a membership view. It creates no game or wallet movement. Keep these records during rollback. Drain community games before running a Worker that predates their access checks. Consult the [recovery runbook](phase-6f.md).
