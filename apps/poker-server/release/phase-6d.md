# Phase 6D | Challenges and cosmetic rewards

## Player experience

Use the public catalog for the challenge menu and the private board for the signed-in player's progress. Finishing objectives awards cosmetics automatically. Each completion also adds one permanent star, even after a player already owns the reward. There is no claim step. Stars cannot be spent, purchased or transferred. They have no effect on XP, chips, buy-ins, winnings, standings or matchmaking.

| Period | Objective | Target in the period | First reward |
| --- | --- | --- | --- |
| Daily | First deal | Finish one cash hand | Table Regular title |
| Daily | Double up | Win a share of two cash pots | Ember frame |
| Weekly | Ten hands | Finish ten cash hands | Tidal frame |
| Weekly | Three visits | Play on three distinct UTC dates | Returning Star title |
| Weekly | On the circuit | Finish a tournament | Contender title |
| Seasonal | Century | Finish 100 cash hands | Centurion title |
| Seasonal | Two weeks of play | Play on 14 distinct UTC dates | Aurora frame |
| Seasonal | Tour veteran | Finish five tournaments | Globetrotter title |
| Seasonal | In the prizes | Place in the money in a tournament | Crown frame |

Permanent star milestones unlock the Stargazer title at 10, Eclipse frame at 30 and Constellation title at 100. Equipping is optional. Render titles as text and frames as a ring around the avatar with a linear gradient between the two ordered hex colors. Use the catalog's names for accessible labels.

## Time and eligibility

All windows start at 00:00 UTC. Weeks begin on Monday. Global seasons follow calendar quarters beginning January 1, April 1, July 1 and October 1. Club leagues keep their own calendars. Timestamps are Unix milliseconds. The start is inclusive and the end is exclusive. Key each occurrence by the pair `(id, startsAt)`. At the end of a window reload the catalog and the board. Use the server dates for countdowns.

- The settlement of a cash hand credits each dealt player once. Private and club games count. A split pot counts once per player who received chips, regardless of the number of side pots.
- A completed tournament credits each entrant once. Tournament hands do not count as cash hands. Registering, joining a waitlist, spectating or playing a cancelled event gives no credit.
- An active date requires a completed cash hand or tournament. Several results on one date count as one active date.
- Counting starts with the first newly processed settlement after the upgrade. Prior lifetime XP and achievements remain intact. A hand in progress at deployment counts when settled. A delayed result up to 48 hours old credits its original window. Older arrivals still update lifetime totals.
- Each objective can complete once per window. An expired objective resets automatically. Earned cosmetics and stars persist. Changing or deleting a profile only affects its display.

## API integration

Read successful responses under `data`. Send the player's bearer access token on private requests. These endpoints do not accept query parameters. Treat responses as uncacheable across sessions.

1. `GET /api/challenges` is public and serves `Cache-Control: private, no-store`. It returns `version`, `objectives`, `cosmetics` and `milestones`. Join each objective's `rewardId` to a cosmetic's `id`. A cosmetic contains a slot, a display name and, for frames, two colors. No download or external image host is required.
2. `GET /api/players/me/challenges` returns the private `objectives`, `stars`, `nextMilestone`, `version` and `inventory`. `current` continues past `target`. For 105 of 100, show 105 as the raw count and clamp the bar at 100%. The next milestone is null after the last reward. Each inventory entry has `id` and `unlockedAt`. Read `current`, `target`, `remaining` and `completedAt` from the objective. Clamp the progress bar to 100%. A null completion time indicates work remains. Refresh on settlement, tournament completion, notification or rollover. Discard the board on logout or account change.
3. Read `equippedCosmetics` from `GET /api/profiles/me`. Resolve IDs using the catalog. A null slot shows the default appearance. `GET /api/profiles` and `GET /api/profiles/{id}` expose equipped IDs for public profiles. Table snapshots, replays, friends, player search and leaderboard rows omit them. Reuse directory results or read the public profile for each missing player. Treat 404 as the default appearance. The existing public profile and public directory include the equipped IDs only. Other players cannot read a private profile or collection.
4. `PUT /api/profiles/me/cosmetics` replaces both slots together. Keep a slot's current value when editing the other. Send both as null to clear the display. A successful response returns `data.equippedCosmetics`. The normal profile editor cannot grant or equip rewards.

Example request body for a player who earned both daily rewards

```json
{"title":"regular","frame":"ember"}
```

| Status | Handling |
| --- | --- |
| 400 | `INVALID_CHALLENGE_QUERY` rejects extra filters. `INVALID_COSMETICS` identifies the invalid `field`. Supply both slots using null or a known ID of the correct type. |
| 401 | Refresh or sign in. Never send another player's ID. |
| 404 | `PROFILE_NOT_FOUND`. Create a profile before equipping. A missing or private public profile also returns 404. |
| 409 | `COSMETIC_LOCKED` leaves both slots unchanged. Reload inventory. |
| 503 | Retry after backoff. |

## Notifications and storage

The existing `progression` inbox and socket event may include `detail.challengeCompletions` (objects with `id` and `startsAt`) and `detail.cosmeticIds` (new unlock IDs). A single notification can cover a level change, badges, multiple challenges and a milestone. Deduplicate by inbox ID. Quiet hours and the progression preference apply. The private board remains authoritative if delivery is interrupted or disabled.

The lobby updates bounded period counters and permanent ownership in the existing progression row within the hand or tournament transaction. Replayed deliveries cannot double-award. Inactive windows are ignored on read and pruned on subsequent settlement. Equipping stores two IDs in the profile object. No new D1 migration, scheduled reset, external service or Cloudflare secret is required.
