# Phase 5C | Club leagues and recurring tournaments

[Phase 5D progression and badges](phase-5d.md) covers private XP, milestones and the optional profile showcase.

Start with an active [club](phase-5b.md). All paths below are relative to `/api/clubs/{id}`. Authenticate with a player bearer token. Read `data` on success and `error.code` on failure. All returned instants are UTC Unix milliseconds.

## Schedule a league

1. As an owner or manager, POST a tournament template to `/templates`. Use the same settings as a scheduled tournament, omitting `clubId` and `startsAt`. Save the returned `id`. Settings apply to each occurrence. No player is automatically registered.

```json
{"name":"Friday Hold’em","buyIn":100,"bigBlind":2,"minPlayers":3,"maxPlayers":18,"seatsPerTable":9,"handsPerLevel":5,"timeBank":30,"prizePercentages":[60,30,10]}
```

2. POST to `/seasons` with that template ID and future local dates. A league groups seasons by name within a club. Use the same league name for successive seasons. The first game sets the local weekday or day of the month and start time.

```json
{
  "league": "Friday Poker",
  "name": "Spring 2027",
  "templateId": "00000000-0000-4000-8000-000000000001",
  "schedule": {
    "firstLocal": "2027-03-05T19:30",
    "endsOn": "2027-04-30",
    "frequency": "weekly",
    "timeZone": "America/Chicago"
  },
  "scoring": {"participation": 1, "byPlace": [10, 6, 3], "perOpponentBeaten": 1}
}
```

Use an IANA time zone and a local clock without an offset. Seconds are optional. The inclusive end date may be up to 366 days after the first game. Schedule the first game within the next 366 days. Use `weekly`, `biweekly` (14 days) or `monthly`. A missing day, such as February 31, moves to the end of that month only. A skipped spring time moves forward by the clock change. A repeated fall time uses the earlier occurrence.

3. Read the returned season's `events`. Use `eventId` as the stable calendar key. The server creates the game up to seven days ahead. Wait for a non-null `tournamentId`, then follow [tournament registration and play](frontend.md) at `/api/tournaments/{tournamentId}`. The tournament includes `seasonId`. Check registration status, remaining capacity and waitlist eligibility there. Buy-ins and payouts use the regular player wallet.

## Member reads

| GET | Fields under data |
| --- | --- |
| `/templates` | `templates` with id, creation time and settings, plus `canManage` |
| `/seasons?offset=0` | `seasons`, `hasMore`, `canManage`. Rows include `club` and `champion`. Includes archives. Advance offset by 50. |
| `/seasons/{seasonId}` | id, club, league, name, templateId, status, starts, ends, schedule, scoring, created, finalized, champion, events, standings, canManage |
| `/seasons/{seasonId}/calendar` | `events` in start order, including results from completed games |
| `/seasons/{seasonId}/standings` | `standings` plus `champion`, null until finalized or if no one scored |

Example calendar row before the game opens (IDs abbreviated).

```json
{"eventId":"event-1","tournamentId":null,"startsAt":1804296600000,"registrationClosesAt":1804296600000,"status":"scheduled","registered":0,"registrationPaused":false,"results":[]}
```

Unopened games on a paused season have calendar status `paused`. A `club_game` inbox item has `detail.tableId`, `detail.name` and an optional `detail.startsAt`. Link to the tournament with the table ID. The notice omits `seasonId`. Read tournament details to resolve the season.

The scheduler checks the next 25 due games every ten minutes. A temporary failure sets `retrying`. An uncreated game past its deadline is `missed`. Each occurrence keeps one tournament ID across retries and deployments. A game that has opened follows the standard tournament lifecycle. Existing club alerts, registered-player reminders and tournament results respect [inbox preferences](phase-5a.md). Optional email reminders require a verified address and opt-in. The reminder scan looks 15 minutes ahead every ten minutes. Delivery is best effort.

## Manager controls

POST an empty JSON object to `/seasons/{seasonId}/{action}`. Refresh the calendar after changes.

| Action | Effect |
| --- | --- |
| `pause` | Suspend creation of future games. Already published tournaments retain their own controls and start deadlines. |
| `resume` | Resume dispatch of eligible games. Past starts are skipped. |
| `sync` | Check due games immediately, including retries after freeing a room. Only active seasons accept sync. A paused season returns 409 `SEASON_CONFLICT` with reason `INVALID_TRANSITION`. |
| `finalize` | Freeze standings and champion. Cancel unpublished dates. All published games must be settled or cancelled first. |
| `archive` | Move a finalized season to read-only history. |

For a published game, use the tournament pause, resume and cancel routes. A season pause never removes a seat or moves chips. Finish running games normally. A finalized season stays locked. Finalizing releases the remaining dates for another season in the same league, even before archive. The original dates and standings remain in history. Names remain unique within the league. Templates and scoring settings are immutable. Choose a new template name for revised settings.

## Scoring and limits

Each completed game awards participation points plus the player's place bonus and the configured bonus for each opponent who finished strictly lower. A tied place gets the same place bonus. Defaults are one participation point, 10/6/3 for the top three and zero per opponent. Awards are whole numbers from 0 to 10,000 per component. Cancelled and missed games never score. Points have no wallet value.

A calendar result records playerId, username, place, prize, participation, placePoints, performance and points. Sort by points, wins, then total prize chips, all descending, then ascending player ID. The first row becomes champion upon finalization. Example standing for a winner in a six-player game with the example scoring.

```json
{"playerId":"p1","username":"river","rank":1,"played":1,"wins":1,"points":16,"prizes":360}
```

- Club limits include 100 named templates, 12 active or paused seasons and 20 open rooms across all games. The existing 30 club writes per minute still applies.
- 400 `INVALID_LEAGUE_INPUT` identifies a field. 403 `CLUB_FORBIDDEN` requires an owner or manager. 404 `CLUB_NOT_FOUND` and `SEASON_NOT_FOUND` protect membership and cross-club access.
- 409 `TEMPLATE_CONFLICT` covers duplicate names or capacity. 409 `SEASON_CONFLICT` covers a missing club template, duplicate name, overlapping league dates, season limit, invalid transition or unsettled games. Check current state before retrying. If creation times out, look up the season by league and name first.

`error.reason` distinguishes season conflicts. Display `error.message` as a fallback when the client encounters an older response.

| Reason | Recovery |
| --- | --- |
| `TEMPLATE_MISSING` | Choose a template owned by this club. |
| `NAME_TAKEN` | Choose a different season name within the league. |
| `OVERLAP` | Move the dates or finalize the conflicting active or paused season. |
| `SEASON_LIMIT` | Finalize one of the 12 active or paused seasons. |
| `INVALID_TRANSITION` | Read the latest season status and select an available action. |
| `OPEN_GAMES` | Finish or cancel published games before finalizing. |
| `STATE_CHANGED` | Refresh standings and season state before retrying. |

A start outside the next 366 days identifies `schedule.firstLocal`, even if the interval is also too long. Invalid zones identify `schedule.timeZone`. An invalid end or excessive span identifies `schedule.endsOn`.

## Staff and operations

In the dedicated staff console open Clubs and select a club. League totals span all seasons. The latest 25 seasons include participation, entries, failures and event details. `CLUB_GAME_LIMIT` means no room was free. `SCHEDULING_FAILED` is retried. `MISSED_START` is terminal. The sampled Durable Object request and write estimates use standard rates before allowances. They are included in club totals and exclude compute, D1, email and shared charges. Use the billing dashboard for actual account charges.

Migration `0021_leagues.sql` adds three tables and indexes. The calendar uses the existing ten-minute trigger. The normal deployment tests a disposable league in staging and checks scheduler dispatch, reminders, replay, standings, cancellation, wallet balances and access before promotion. During rollback retain the additive tables and preserve existing games. Restore the scheduler before the next unpublished start.
