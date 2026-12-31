# Phase 8E.1 | Frontend integration stabilization

The player API keeps the existing routes. Read HTTP errors under `error` and table socket errors under `payload`. Branch on codes, as messages can change.

## Resume a seat safely

1. Read `GET /api/matchmaking` after sign-in, a move or a silent `matchmaking_changed` notification. Use `?tableId=<uuid>` for a particular public cash table. This also returns that seat’s consolidation consent.
2. Use `data.currentSeat` for resume controls. A null value means there was no destination to check. A missed arrival can give the following valid result, shown with unrelated fields omitted.

```json
{
  "lastMatch": { "state": "seated", "tableId": "18ddba96-701f-4ca8-9c71-e2b437a39e7b", "seatIndex": 1 },
  "currentSeat": { "state": "absent", "tableId": "18ddba96-701f-4ca8-9c71-e2b437a39e7b", "seatIndex": null, "expiresAt": null }
}
```

3. Keep `lastMatch` for retry history. For `awaiting_arrival`, open a new destination socket. For `disconnected`, reconnect. Both allow 30 seconds. For `seated`, check `expiresAt`. REST-only cash seats initially have a 120-second deadline. A connected seat has no idle deadline.
4. For `absent`, refresh the wallet and table before offering a new buy-in. For `unknown`, retry the read. Never automatically submit another buy-in. See [cash seat deadlines and wallet fields](phase-7c.md#check-the-live-seat).

Use `config.requiresPassword` for the password prompt and `config.isPrivate` for visibility. Club and community rooms use membership. Passwords are omitted from table responses.

## Handle refusals

| Operation | Server signal | Client action |
| --- | --- | --- |
| Community membership revoked | `community_access_revoked`, then 4003 with reason `Community access revoked` | Clear protected state. Recheck access if only the close arrives. |
| Viewer tries to reserve or join | `SPECTATOR_ONLY` with `success:false`, `error:"Watch only"` and `stateVersion` | Keep the viewer in spectator mode. |
| Registration attribution | 400 `ATTRIBUTION_INVALID` | Two well-formed but unknown codes identify `referralCode`. Show a form-level error only when `error.field` is absent. See [registration examples](phase-8c.md#registration-error-examples). |
| Tournament ticket | 409 `STORE_PAUSED`, `TICKET_UNAVAILABLE` or `TICKET_INELIGIBLE` | Disable ticket use, refresh inventory or select an eligible event, respectively. Never silently switch to chips. |
| Claim a reward | 409 `REWARD_INVALID` or `REWARD_LOCKED` | Refresh an unknown ID from the catalog. For a known locked ID, show the unlock objective. |

## Retest checklist

- [Community games](phase-8d.md) · Check viewer chat during an active hand and between hands. Verify club standings and REST synchronization separately.
- [Attribution](phase-8c.md) · Test uppercase referral input and an invalid campaign paired with a valid referral.
- [Economy](phase-8e.md) · Confirm a pause refuses new ticket holds while replay and settlement remain available. Check the balance, pending chips and inventory after refusals.
- [Statistics](phase-6b.md#interpreting-the-numbers) · Both basic and advanced statistics include `handsWonPercent`. Keep this percentage separate from `winRate` in BB/100.
- [Rankings](phase-7e.md) · Compare eligible settled hands per player. A late joiner can have fewer hands than the table.
- [Notifications](phase-7f.md) · Disable `inApp.tables` and check new inbox IDs. A silent refresh is still expected.
- [Fairness](phase-8b.md) · Preserve the original live commitment independently of hand history.
