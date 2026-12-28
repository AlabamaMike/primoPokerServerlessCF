# Staff console

Open the [production console](https://primo-poker-admin.alabamamike.workers.dev/) or [staging console](https://primo-poker-admin-staging.alabamamike.workers.dev/). Each environment has separate identities and data. Sign in with a staff username and access key. The console refreshes live tables every ten seconds while visible. It covers tables publishing activity in the last day and upcoming scheduled tournaments. Check the update timestamp before acting.

The console Worker serves only the sign-in page, its workspace and the staff API. It calls the matching backend through a private Cloudflare service binding to `StaffService`. It has no player signing secrets or direct storage bindings. The player Worker returns 404 on `/admin` and `/api/admin/*`. Staff identities have no player profile, seat, chip balance or personal wallet. Old player grants in `staff_roles` have no effect.

## Provisioning and revocation

A trusted D1 operator verifies the environment, person and role. There is no online signup or privileged player flag. Do not reuse keys across users or environments.

1. Run `node staff-key.cjs` in a private terminal without session logging. Save the access key directly in the staff member's password manager. Never send it in chat, a URL, SQL, a ticket or a command-line argument.
2. Use the generated UUID and SHA-256 digest with the following parameterized statement in the matching D1 database. Usernames are case insensitive, 3–64 ASCII letters, digits, periods, underscores or hyphens. Use Unix milliseconds for expiry or null for ongoing access.
3. Record the staff ID and authorization in the operator change log. Verify the role on sign-in.

```sql
INSERT INTO staff_accounts(id,username,key_hash,role,expires_at) VALUES(?,?,?,?,?);
```

To revoke access, delete the staff account by its immutable ID. D1 cascades the deletion to all staff sessions. Prior audit entries and issued restrictions retain the actor ID.

```sql
DELETE FROM staff_accounts WHERE id=?;
```

For key rotation, generate a fresh key and use only its new digest. In one D1 batch, update `key_hash` by existing staff ID and delete all `staff_sessions` for that `staff_id`. Never reuse a retired staff ID.

| Role | Capabilities |
| --- | --- |
| All staff | Search players, inspect restrictions and view live tables, tournaments and redacted completed hands |
| moderator | Mute or unmute chat and suspend or restore player access |
| finance | Inspect wallets, adjust available chips and reverse withdrawals |
| auditor | Read wallets and the full staff audit log |
| admin | All of the above plus permanent bans and ban removal |

Suspending or banning a player revokes sessions and closes known sockets. Each socket input also checks restrictions. Normal cash reconnect grace, hand clocks and tournament rules still govern seats and held chips. Lifting a suspension does not lift a permanent ban. Affected users sign in again after access is restored.

## HTTP contract

Use `/api/admin` on the console origin. POST `/login` accepts JSON with `username` and `accessKey`. Each successful login sets a secure, host-only, HTTP-only, SameSite Strict cookie with a 30-minute maximum lifetime. GET `/me` returns `staffId`, `username` and `role`. Every operation checks the current session, account expiry and role. POST `/logout` with an empty JSON object revokes that session. POST requests require a matching Origin and JSON content type. Cross-origin calls and player bearer tokens are rejected.

GET `/players?q=` matches username or exact ID. GET `/players/{id}` includes active restrictions. GET `/tables` and `/tables/{id}` include private rooms and tournament assignments. Staff never receive passwords, deck order or unrevealed private cards. GET `/hands?id=` accepts a game, table or player UUID for 90 days of completed hands. GET `/players/{id}/wallet` shows available and held chips and up to 100 recent transactions. GET `/audit?id=` filters by target. Lists accept `limit` (1–100, default 25) and `offset`. Audit entries include the signed-in staff ID, role, server time, target, action, reason, outcome and details. Avoid secrets or personal information in reasons.

POST to `/players/{id}/{action}` with JSON. Every change requires a 3–500 character `reason`.

- `mute` and `suspend` require integer `durationSeconds` from 1 through 31536000.
- `unmute`, `unsuspend`, `ban` and `unban` take only the reason.
- `adjust` requires a signed, nonzero integer `amount` up to 50,000 play chips in either direction. Debits cannot consume reserved chips.
- `refund` requires the original withdrawal's `transactionId`. It reverses that retained withdrawal in full, once. Buy-ins and tournament holds must settle through the table.

Both wallet changes require a fresh UUID `idempotencyKey` per operation. The same actor must replay the identical payload and key after a timeout. A pending audit row is an unresolved receipt. Inspect the audit ID and original details and retry with that ID as the key. Never issue a replacement credit on a new key. A reused key with different parameters returns 409.
