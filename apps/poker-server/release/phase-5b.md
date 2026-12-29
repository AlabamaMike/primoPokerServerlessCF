# Phase 5B · Private clubs and home games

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

Limits are 10 owned clubs per player, 100 roster records per club including pending, invited and banned players, and 20 open rooms per club. A multi-table event counts as one room. A player may make 30 club mutations per minute and 10 reports per rolling day. Handle 400 for invalid fields, 401 for expired credentials, 403 for insufficient permissions or hosting limits, 404 for unavailable clubs and games, 409 for state conflicts and 429 for rate limits. On a conflict, refresh before trying again. A successful membership change with `synchronized:false` is committed. A room failed to acknowledge its refresh and must check membership on next activity.

## Playing and results

Owners and managers add `clubId` to the existing `POST /api/tables` or `POST /api/tournaments` body. Omit any table password. The server sets private visibility. For example, schedule a tournament using a future ISO timestamp within 30 days. Replace both placeholders before sending.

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
