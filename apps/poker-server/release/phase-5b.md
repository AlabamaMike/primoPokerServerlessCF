# Phase 5B · Private clubs and home games

[Phase 5C leagues and recurring tournaments](phase-5c.md) covers templates, calendars, points and season controls.

[Phase 5B.1 integration changes](phase-5b1.md) cover silent updates, browser errors, seat watches and API validation.

Use a player bearer token for every club request, including table and tournament reads. Send JSON on POST, including `{}` for empty actions. Read `data` on success. IDs and join codes are UUIDs. Keep codes out of logs, analytics and links to public games.

## Getting started

1. Create a club with `POST /api/clubs` and `{"name":"Friday Poker","description":"Weekly home game"}`. Save `data.id`. The creator becomes the owner.
2. Invite an existing player with `POST /api/clubs/{id}/invite` and `{"playerId":"<uuid>"}`. The invitee can find it in `GET /api/clubs` under `data.clubs` and POST `{}` to `/api/clubs/{id}/accept`.
3. Alternatively, share `data.joinCode` privately. A player can POST `{"code":"<uuid>"}` to `/api/clubs/join`. Membership stays pending until a moderator approves it.
4. Open `GET /api/clubs/{id}/lobby`. Only active members can see the lobby. The club ID alone never grants a seat or spectator access.

## Roster and actions

`GET /api/clubs` lists the caller's active, invited and pending memberships with the club status. Read `GET /api/clubs/{id}` or `/lobby` for the current club, caller role and state, members with `playerId`, `username`, `role` and `isOnline`, cash `tables`, up to 50 `tournaments` with ongoing events first, and `leaderboard`. Presence includes connected table and inbox sockets. Moderators also see outstanding `requests` including invitations and bans, and the latest 100 actions in `history`. Managers and owners see the join code. `/members` and `/leaderboard` return those individual collections.

POST to `/api/clubs/{id}/{action}`. Roles include the privileges of lower roles. Only the owner may change a manager or moderator's membership. A non-owner can leave voluntarily.

| Who | Action | JSON fields or effect |
| --- | --- | --- |
| Invitee or applicant | `accept`, `decline` | Accept an invitation or decline it. Decline also withdraws a pending request. |
| Member | `leave`, `report` | Leave with an empty object. Report sends `message` (3–1,000 characters) privately to platform staff. |
| Moderator | `invite`, `approve`, `reject` | Send `playerId`. Reject also withdraws an outstanding invitation. Blocked pairs cannot invite each other. |
| Moderator | `remove`, `ban`, `unban` | Send `playerId`. Removal allows a new request. A ban prevents it. Unbanning requires a fresh application or invitation. |
| Manager | `update`, `rotate-code` | Replace `name` (3–50 characters) and optional `description` (up to 500). Rotate with an empty object to invalidate the previous code. |
| Manager | `announce` | Send `message` (3–1,000 characters). |
| Owner | `role` | Send `playerId` and `role` of `manager`, `moderator` or `member`. |
| Owner | `transfer`, `archive` | Transfer to an active `playerId` and become a manager. Archive permanently with an empty object after closing every game. |

Limits are 10 owned clubs per player, 100 roster records per club including pending, invited and banned players, and 20 open rooms per club. A multi-table event counts as one room. A player may make 30 club mutations per minute and 10 reports per rolling day. Handle 400 for invalid fields, 401 for expired credentials, 403 for insufficient permissions, 404 for unavailable clubs and games, 409 for state conflicts and 429 for rate limits. On a conflict, refresh before trying again. A successful membership change with `synchronized:false` is committed. A room failed to acknowledge its refresh and must check membership on next activity.

## Playing and results

Use `canManage` on the authenticated event, its registrations and the club lobby tournament row. It reflects the caller’s role. Check event status separately. Only managers receive the waitlist arrays. Owners and managers add `clubId` to the existing `POST /api/tables` or `POST /api/tournaments` body. Omit any table password. The server sets private visibility. For example, schedule a tournament using a future ISO timestamp within 30 days. Replace both placeholders before sending.

```json
{
  "name": "Friday knockout",
  "clubId": "<club UUID>",
  "buyIn": 500,
  "maxPlayers": 18,
  "seatsPerTable": 9,
  "minPlayers": 4,
  "prizePercentages": [60, 30, 10],
  "startsAt": "<future ISO timestamp>"
}
```

Use existing registration, table join, action, leave and authenticated socket flows. Any club manager can manage registration and POST `{}` to `/api/tables/{tableId}/close` for an empty club cash table. The club never holds a separate wallet. The existing player wallet reserves entries, settles cash exits and pays prizes.

On `club_access_revoked` or socket close code 4003, discard the club view and stop reconnecting. A removed player leaves cash play through normal settlement, including any pending all-in. Unstarted entries are released. Running tournament stacks remain in play under disconnect and turn clocks. Staff suspension denies access, returns cash seats through settlement and cancels open registration. Restoration does not reinstate released seats.

Club games stay out of public discovery and platform player rankings. Participants retain their own hand histories under the existing retention policy. Club standings show current members ordered by `netChips`, then cash hands and player ID. Cash metrics are `handsPlayed`, `handsWon` and `cashNet`. Tournament metrics are `tournamentsPlayed`, `tournamentsWon`, `tournamentPrizes` and `tournamentNet` after buy-ins. Combined net is cash net plus tournament net.

## Notifications and staff operations

The [player inbox](phase-5a.md) uses `ref` for the club ID on `club_invite`, `club_request`, `club_joined`, `club_announcement`, `club_game` and `club_seat`. Read `detail.name` and optional `detail.message`, `detail.tableId` or `detail.startsAt`. A seat alert means a full cash table opened up. Refresh the lobby before joining. Existing category preferences and quiet hours apply. Registered players use the normal scheduled event reminder service and opt-in email preferences.

The separate staff console has a **Clubs** tab. Administrators, auditors and platform moderators can review `GET /api/admin/clubs` with `id` or `limit` and `offset`, and `GET /api/admin/clubs/{id}`. Only administrators can POST `action` of `suspend`, `restore` or `resolve` with a `reason` (3–1,000 characters) and `reportId` for resolution. Review and action records go to the staff audit log. Club roles do not confer any staff access.

Usage includes open rooms, empty and occupied cash tables, completed hands, table and seat time, and sampled inputs, alarms, socket messages and state saves. Counters publish with normal room changes. Read-only traffic may be lost on eviction. The USD estimate prices non-message inputs plus one request per 20 socket messages and one write per save at standard Durable Object rates before shared allowances. It excludes compute, D1, shared services and storage. Use the Costs tab for account-level billing. Play hours measure activity. Consult Cloudflare for billed duration.

## Response examples and close behavior

The examples abbreviate UUIDs. `GET /api/clubs` returns `data.clubs` with entries such as the following.

```json
{"id":"club-id","name":"Friday Poker","description":"Weekly game","created":1893456000000,"status":"active","role":"manager","state":"active"}
```

The detail and lobby routes return the following shape under `data`. The example shows selected fields from game summaries. A member sees no `joinCode`, `requests` or `history`. The `members` and `leaderboard` routes return just the corresponding named array inside `data`.

```json
{
  "id":"club-id","name":"Friday Poker","description":"Weekly game","role":"manager","state":"active",
  "status":"active","revision":8,"created":1893456000000,"joinCode":"code-id",
  "members":[{"playerId":"p1","username":"river","role":"manager","state":"active","isOnline":true,"updated":1893456000000}],
  "requests":[{"playerId":"p2","username":"blind","role":"member","state":"pending","updated":1893456001000}],
  "history":[{"actor":"p2","action":"request","target":"p2","created":1893456001000}],
  "leaderboard":[{"playerId":"p1","username":"river","handsPlayed":4,"handsWon":1,"cashNet":10,
    "tournamentsPlayed":1,"tournamentsWon":0,"tournamentPrizes":0,"tournamentNet":-100,"netChips":-90}],
  "tables":[{"id":"room-id","clubId":"club-id","name":"Friday cash","format":"cash","gameType":"texas_holdem",
    "bettingStructure":"no_limit","private":true,"players":0,"maxPlayers":6,"online":0,"spectators":0,"status":"waiting",
    "smallBlind":1,"bigBlind":2,"minBuyIn":20,"maxBuyIn":200}],
  "tournaments":[{"id":"event-id","tableId":"event-id","clubId":"club-id","name":"Weekly tournament","canManage":true,
    "status":"registering","creatorId":"p1","creatorUsername":"river","buyIn":100,"registered":1,"maxPlayers":9,
    "entrants":["p1"],"entrantDetails":[{"id":"p1","username":"river"}],"startsAt":1893459600000,
    "registrationOpen":true,"waitlistOpen":false,"waitlisted":0,"tables":[],"finishes":[]}]
}
```

`POST /api/tables/{id}/close` returns `{"success":true,"data":{"closed":true}}`. Refusals include 403 “Club manager required”, 409 “Close an empty cash table only” and 404 “Table not found”. Table sockets close with 1000 “Table closed”, 1000 “Club event ended” or 4003 “Club access revoked”. Refetch on a `club_changed` inbox frame even when no table is open. `update` reaches active members and `unban` reaches the affected player. Unbanning does not restore membership. On `archive`, discard club links and refresh unread counts. Archived club notices are excluded from both inbox pages and unread totals, including notices created before this release. Club audit history stays available to staff.

Nonmembers receive the same 404 “Table not found” for reads, seats, joins, registrations and socket handshakes as for unknown games. With `browser=1` the server sends `TABLE_UNAVAILABLE` then close 4000. An authorized member opening a finished club tournament receives `TOURNAMENT_CLOSED` and close 4000. Banned and unknown join codes both return `CLUB_NOT_FOUND`. Public invites and watches on club games return 404 `TABLE_UNAVAILABLE`. A running tournament cannot be cancelled.

A malformed `clubId` returns 400 `INVALID_CLUB_INPUT` with `field: "clubId"`. For hosting errors, handle `CLUB_FORBIDDEN` (403), `CLUB_PASSWORD_UNSUPPORTED` (400) and `CLUB_GAME_LIMIT` (409). The 409 responses `CLUB_OWNERSHIP_LIMIT`, `CLUB_ROSTER_FULL` and `CLUB_GAMES_OPEN` distinguish ownership, roster and archival limits. Other conflicts use `CLUB_CONFLICT`. Invalid inputs use `INVALID_CLUB_INPUT`. Rate limits use `CLUB_RATE_LIMIT` and `CLUB_REPORT_LIMIT`.
