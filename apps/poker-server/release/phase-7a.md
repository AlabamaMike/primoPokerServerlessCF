# Phase 7A · Launch controls

## Player integration

Read [public status](https://primo-poker-server.alabamamike.workers.dev/api/status) before registration. On sign-in fetch `GET /api/players/me/status` with the bearer token for the effective feature flags. Both return JSON under `data`, support browser access and prohibit caching. Refresh on reconnect, after a rejected operation, on each scheduled boundary and whenever the table or notification WebSocket sends `service_status`. The frame payload contains the **public** snapshot. Players in an invitation group should refresh personalized flags before hiding a feature.

```json
{
  "revision": 12,
  "registration": "invite",
  "serverTime": 1800000000000,
  "financialFreeze": false,
  "features": {
    "tournaments": true,
    "transfers": false,
    "deposits": true,
    "chat": true,
    "newTables": true
  },
  "maintenance": {
    "message": "Scheduled service update",
    "start": 1800000060000,
    "end": 1800000660000,
    "secondsUntilStart": 60,
    "secondsUntilEnd": 660,
    "active": false
  }
}
```

Timestamps are Unix milliseconds. Maintenance is null outside a scheduled or active window. Render the message as plain text. Anchor a countdown to serverTime plus elapsed time since the response. The same revision can transition to active and back to null. Ignore older snapshots using revision and then serverTime. Keep action clocks, hand results, state sync and settlement visible while a hand is in flight. Refresh the wallet when the player stands up. A tournament may remain running while waiting for the next deal.

For `POST /api/auth/register`, add `inviteCode` to the existing JSON when supplied. It must contain exactly 32 lowercase hexadecimal characters. Never put it in a URL or telemetry. Omit the key when unused. Open mode ignores empty or unusable codes and redeems valid ones, invite mode requires one and closed mode rejects all new registrations. Sign-in and account recovery remain available. A failed insert does not spend a use.

| HTTP | error.code | Client behavior |
| --- | --- | --- |
| 403 | INVITE_REQUIRED | Request a code. |
| 403 | INVITE_INVALID | In invite mode, ask for a new code. Expired, revoked and exhausted codes have the same response. |
| 403 | REGISTRATION_CLOSED | Hide signup. Keep sign-in available. |
| 409 | REGISTRATION_LIMIT | Registration capacity resets at midnight UTC. |
| 409 | STATUS_CHANGED | Reload status before resubmitting. |
| 409 | PLAYER_CAPACITY | Wait for a funded player to leave. Keep existing connections open. |
| 403 | FEATURE_DISABLED | Disable the affected action and refresh personalized settings. |
| 503 | FINANCIAL_FREEZE | Stop initiating wallet writes or joining funded seats. Continue displaying balances. |
| 503 | MAINTENANCE | Display the service notice. Keep the current hand connected. |

Socket errors use `type: "error"` with `payload.code` and `payload.error`. Do not automatically replay financial writes when service returns. Reconcile the wallet and reuse the original idempotency key if needed.

## Staff operations

Open **Launch Controls** in the [dedicated staff console](https://primo-poker-admin.alabamamike.workers.dev/). Only the admin role can manage policy or invitations. The player Worker does not expose these staff routes. Revising a policy requires a reason and the current revision. A stale editor gets 409. Refresh before editing again. Revision zero means open registration, all features on, no caps, no freeze and no scheduled window.

- Daily registrations include all newly created accounts since 00:00 UTC. Concurrent players are unique people with funded cash or tournament seats, including pending reservations. A second seat for the same player consumes no extra player slot. Spectators and signed-in browsers without seats do not count. Lowering a limit preserves current seats. The console refreshes counts every 15 seconds. Seats from the previous Worker enter the index when their table next wakes.
- Enter a group name starting with a lowercase letter, using up to 32 lowercase letters, digits, underscores or hyphens. Issue an expiring code for 1–10,000 uses within a year. Save the code immediately and distribute it privately. Staff can review uses and revoke future redemptions. Existing accounts keep their group. To end early access, remove the group's grants. The console lists up to 100 invitations and the latest 100 redemptions per code.
- Turn a switch off globally and enable it under **Early access** for selected invitation groups. New cash table creation, tournaments, deposits, transfers and chat have independent switches. The tournament switch controls new events and entry, including waitlists. Already funded events can finish. Use maintenance to pause play.
- Emergency suspension blocks player wallet mutations, staff adjustments and new buy-ins even with a cohort grant. Internal settlement, journal recovery, tournament refunds, leaving via the table and completing play remain possible. The wallet cashout API is suspended during a freeze. Use the table leave action.
- Schedule one maintenance interval up to seven days using local console time, or choose **Start now**. Check the end time and player message. Publish settings to apply. The server rejects new registrations, seats, games, wallet writes and chat during the interval. Connected cash games finish the hand and release stacks through the wallet journal. A started drain completes even if maintenance ends early. Tournaments retain holds, finish the current round and resume after maintenance. Staff can clear the schedule and publish to reopen early.
- Review policy history and restore a previous revision to publish a new audited version. Restore does not undo play, wallet changes, invitation issuance, redemptions or revocations. If notification dispatch fails, verify the saved revision and republish. Clients can always re-read status. A Worker rollback to a version before Phase 7A stops enforcement. Restore open defaults and verify settlement before any planned downgrade.

## Deployment gate

Migration 0023 adds policy revisions, invitation digests, redemption records, seat tracking and indexes. It leaves existing player balances untouched. The release runner checks local Workers and isolated staging, restores the prior policy and revokes disposable invitations. The staging exercise includes simultaneous redemption, stale writes, role denial, cohort flags, emergency suspension, scheduled socket announcements, cash settlement, tournament recovery and console behavior. Production validation uses read-only probes.
