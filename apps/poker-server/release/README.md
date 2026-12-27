# Primo Poker Worker release

This directory builds the server from TypeScript sources using package versions pinned independently of the desktop client. Use Node.js 24 and run the following from this directory.

```sh
npm ci --workspaces=false
npm run build
node --test directory.test.cjs
npm run test:staging
```

The build writes `dist/backend.mjs`. The staging command creates two synthetic players with random credentials on the staging Worker. It exercises password login, access and refresh tokens, public and hidden tables, live seat counts, friend invitations and removal, profile visibility and deletion, wallet operations with play chips, two WebSockets, a showdown, a fold on the next hand, and logout. It uses no production accounts. The synthetic player rows remain in staging.

## Published build

- GitHub base commit `831232f5b8c9c3ad5d18b5919da54cce95baa46c` plus local migrations and release fixes
- Production Worker `primo-poker-server` version `0a9f6424-0906-4b19-ab0e-ab65a0cc9167`
- Staging Worker `primo-poker-server-staging` version `6b8d999f-3065-44bc-95b5-d1f7fa097e3c`
- Bundle SHA-256 `dada130cae8e3857d287b523c407be5fdb45aaf3e79c756bedee46a75cfbebd6`
- D1 schema through `0010_game_players_fk.sql` and Durable Object migration tag `v7`

Cloudflare received the same ES module for both environments with separate bindings. Production retains its original D1 database, sessions KV, existing Durable Objects, queue, analytics, encryption key, and two R2 bindings. Migration v7 adds the SQLite-backed `LobbyDirectory` under `LOBBY_COORDINATOR`. It uses no new D1 tables. See the [frontend guide](frontend.md) for endpoints, privacy defaults and limitations. JWT and wallet signing keys are Cloudflare secrets. Never restore the old public signing key.

Check live bindings before a future deployment. The historical Wrangler configuration is not a complete inventory. In particular, the account reported R2 disabled, the avatar bucket is unbound, and the two inherited R2 bindings have not been verified. The deployment did not change scheduled triggers. Do not reapply Durable Object migrations to existing namespaces. A rollback must preserve the new namespaces and secret bindings.

The wallet test exercises simulated chips independently from table seating. No bank transaction or real-money settlement is performed. The gameplay test covers two seated players and does not certify multi-table tournaments, side pots, or recovery of interrupted games.
