# Primo Poker Worker release

This directory builds the server from TypeScript sources using package versions pinned independently of the desktop client. Use Node.js 24 and run the following from this directory.

```sh
npm ci --workspaces=false
npm run build
npm run test:staging
```

The build writes `dist/backend.mjs`. The staging command creates two synthetic players with random credentials on the staging Worker. It exercises password login, access and refresh tokens, wallet operations with play chips, two WebSockets, a showdown, a fold on the next hand, and logout. It uses no production accounts. The synthetic player rows remain in staging.

## Published build

- GitHub base commit `831232f5b8c9c3ad5d18b5919da54cce95baa46c` plus local migrations and release fixes
- Production Worker `primo-poker-server` version `2443514f-8cb7-4dff-9684-e435c910bd8a`
- Staging Worker `primo-poker-server-staging`
- Bundle SHA-256 `3a2e0a0d482e7729ee5845907d3df6fe9bdb540611c7111d5cea4011711346c8`
- D1 schema through `0010_game_players_fk.sql` and Durable Object migration tag `v6`

Cloudflare received the same ES module for both environments with separate bindings. Production retains its original D1 database, sessions KV, existing Durable Objects, queue, analytics, encryption key, and two R2 bindings. The new metrics KV and three new SQLite Durable Object classes are live. JWT and wallet signing keys are Cloudflare secrets. Never restore the old public signing key.

Check live bindings before a future deployment. The historical Wrangler configuration is not a complete inventory. In particular, the account reported R2 disabled, the avatar bucket is unbound, and the two inherited R2 bindings have not been verified. The deployment did not change scheduled triggers. Do not reapply Durable Object migrations to existing namespaces. A rollback must preserve the new namespaces and secret bindings.

The wallet test exercises simulated chips independently from table seating. No bank transaction or real-money settlement is performed. The gameplay test covers two seated players and does not certify multi-table tournaments, side pots, or recovery of interrupted games.
