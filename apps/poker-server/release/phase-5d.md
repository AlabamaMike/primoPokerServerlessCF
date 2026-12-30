# Phase 5D | Player progression, achievements and badges

Use a player bearer token for private reads and writes. Read the response under `data`. Progress belongs to the signed-in account and survives profile deletion. XP and badges are cosmetic. They cannot fund a seat, change a wallet, affect prizes or change league standings.

## Building a player progress screen

1. Read `GET /api/achievements` for the public versioned catalog. It supplies 19 definitions, XP weights, the level step and the maximum number of featured badges. Use the stable string ID for each badge. Rarities are common, rare, epic and legendary.
2. Read `GET /api/players/me/progression` when the signed-in player opens the screen or finishes a game. Set the level bar to `(xp - levelStartXp) / (nextLevelXp - levelStartXp)`. Read `xpToNextLevel` directly for the remaining XP.
3. Use `achievements` for the full collection and `milestones` for the next unearned threshold per metric. Each entry includes the actual count, target, remaining amount, unlock state and timestamp. A player can have more than one milestone in progress.
4. Read `GET /api/profiles/me` for the current ordered `featuredBadgeIds`. Join the IDs to the catalog by ID. Discard private progress, profile data and queued notices on logout or account change.

Example of selected progress fields after a player wins their first cash hand. Arrays are abbreviated.

```json
{
  "version":1,"level":1,"xp":10,"levelStartXp":0,"nextLevelXp":100,"xpToNextLevel":90,
  "totals":{"cashHands":1,"cashWins":1,"tournamentsPlayed":0,"tournamentsPaid":0,
    "tournamentsWon":0,"leagueEvents":0,"leagueWins":0,"seasonTitles":0},
  "unlockedCount":2,
  "achievements":[{"id":"first-hand","name":"Welcome to the Table","description":"Complete a cash hand",
    "rarity":"common","metric":"cashHands","target":1,"current":1,"remaining":0,
    "unlocked":true,"unlockedAt":1798000000000,"imported":false}],
  "milestones":[{"id":"ten-hands","name":"Regular","description":"Complete 10 cash hands",
    "rarity":"common","metric":"cashHands","target":10,"current":1,"remaining":9,
    "unlocked":false,"unlockedAt":null,"imported":false}]
}
```

The private `GET /api/profiles/me/achievements` endpoint returns only unlocked entries. The older `GET /api/profiles/me/achievement-progress` still returns an array with `achievementId`, `category` and ISO unlock dates. Other unlock times use UTC Unix milliseconds. Historical counters can establish that a badge was earned without establishing when. For those entries use `unlocked:true`, `imported:true` and a null time. Never infer the unlock state from a timestamp.

## XP and awards

| Recorded result | XP |
| --- | ---: |
| Complete a cash hand | 5 |
| Receive a share of the cash pot | +5 |
| Finish a tournament | 30 |
| Receive a positive tournament prize | +10 |
| Win the tournament | +60 |

Cash play includes public, private and club tables. A split counts once for each player who receives a share. Tournament hands do not earn individual cash credit. A tournament win with a prize earns 100 XP in total. League events also count toward the league badges. A title is awarded from the first row of finalized season standings and remains valid after archival. No XP is awarded for waiting, spectating, a registration alone, cancellation, a wallet transaction or a season title.

Players start at level 1. Advancing from level N costs 100 × N XP. Cumulative thresholds for levels 2 through 5 are 100, 300, 600 and 1,000 XP. The server applies the rules and returns the current level.

## Displaying badges

Create or edit the profile with [the profile API](frontend.md). Send an ordered selection to `PUT /api/profiles/me/badges`.

```json
{"badgeIds":["first-hand","first-win"]}
```

The response contains `data.featuredBadgeIds`. Send `{"badgeIds":[]}` to clear the selection. Each write replaces the selection. The normal profile editor cannot grant or pin badges.

- `GET /api/profiles/me` can return a private placeholder without `createdAt`. Registering does not create a saved social profile. Save it with `PUT /api/profiles/me` before equipping badges or cosmetics. Profiles start with an empty selection. A private profile retains the selection for its owner. Publishing a profile also publishes its selected badges, including any league badges chosen by the player.
- Public profile reads include `featuredBadgeIds`. `GET /api/profiles/{playerId}/achievements` returns an array directly under `data`, in showcase order. Private and missing profiles both return 404 `PROFILE_NOT_FOUND`. No XP, dates, private totals, club identifiers or full collection are included.
- Deleting the profile removes its showcase. Creating a new profile starts with an empty showcase.
- Handle 400 `INVALID_BADGES` for invalid, unknown, repeated or excess IDs, 401 for authentication, 404 `PROFILE_NOT_FOUND` for a missing editable profile and 409 `BADGE_LOCKED` for an unearned badge. A private or missing public profile returns 404. Retry a 503 after refreshing account state.

## Notifications and operations

Listen on the [notification socket](phase-5a.md). A `progression` inbox item can combine multiple badge IDs and a level-up. Its `detail` may look like this.

```json
{"xp":100,"level":2,"levelUp":true,"badges":["first-tournament","first-prize","tournament-winner"]}
```

Season champion notices contain only `badges` and `levelUp`. Refresh progress on receipt and deduplicate by inbox item ID. Quiet time and the optional `inApp.progression` switch apply. New accounts default to enabled. Older clients can omit the key without resetting a prior opt-out. Notification delivery is best effort. When progression is disabled the server skips the inbox item. Refresh manually after play. The private progression read remains authoritative. Retry 503 `PROGRESSION_UNAVAILABLE` with backoff.

The lobby records progress in SQLite within the existing transaction for hand and tournament receipts. Previous cash totals and tournament finishes are included without sending historical alerts. D1 migration `0022_season_champions.sql` indexes the existing finalized standings. The staff notification report includes progression item volumes. Preserve the additive index and lobby storage on rollback.
