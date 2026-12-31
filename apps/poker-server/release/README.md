# Primo Poker Worker release

[Phase 8A launch operations](phase-8a.md) covers Live Health, verified staff email, daily summaries, regression alerts and wallet containment.

[Phase 8F capacity and hosting costs](phase-8f.md) covers compact state synchronization, the staging workload, spending controls and per-player economics.

[Phase 8E.1 integration changes](phase-8e1.md) covers live seat checks, password prompts, viewer permissions and stable registration and reward errors.

[Phase 8D community games](phase-8d.md) covers invitation tickets, home games, time zones, club competitions and spectator briefings.

[Phase 8E reward points](phase-8e.md) covers the catalog, premium cosmetics, ticket entry, refunds and administrator controls.

[Phase 8C acquisition](phase-8c.md) covers referral links, campaign setup, onboarding rewards and ledger reconciliation.

[Phase 8B game fairness](phase-8b.md) covers live hand receipts, the independent verifier, disputes and staff investigation.

[Phase 7F public launch preparation](phase-7f.md) covers the launch review and nine frontend observations, including seat arrival, consent and lobby filtering.

[Phase 7E competitive rankings and seasons](phase-7e.md) covers cash and tournament ratings, privacy, qualification and final standings.

[Phase 7D engagement and player retention](phase-7d.md) covers private activity, weekly goals and optional inbox recaps.

[Phase 7 backend roadmap](../../../PHASE_7_ROADMAP.md)

[Phase 7C cash matchmaking](phase-7c.md) covers Quick Seat, waitlists, scheduled games and opt-in consolidation.

[Phase 7B analytics and beta operations](phase-7b.md) covers authenticated feedback, admin reporting, cost scenarios and operational alerts.

[Phase 7A.1 frontend fixes](phase-7a1.md) maps the 16 acceptance findings to API and socket changes.

[Phase 7A launch controls](phase-7a.md) covers invitations, feature flags, service status, maintenance and settlement.
[Phase 6F production readiness](phase-6f.md) covers launch checks, recovery rehearsals and security review.

[Phase 6E scaling and Cloudflare usage](phase-6e.md) covers load testing, wallet storage and safe rollback.

[Phase 6D challenges and rewards](phase-6d.md) covers daily, weekly and seasonal goals, titles and avatar frames.

[Phase 6C hand replay](phase-6c.md) covers personal cards, decision history and equity.

[Phase 6B advanced player statistics](phase-6b.md) covers private position, aggression and performance reports.

[Phase 6A game integrity](phase-6a.md) covers the staff review queue, replay, alert thresholds and scan costs.

[Phase 5D progression and badges](phase-5d.md) covers private XP, milestones and the optional profile showcase.

[Phase 5C leagues and recurring tournaments](phase-5c.md) covers templates, calendars, points and season controls.

[Phase 5B.1 integration changes](phase-5b1.md) cover silent updates, browser errors, seat watches and API validation.

[Phase 5B private clubs and home games](phase-5b.md) covers the player API, game access, notifications and staff console.

This directory builds the server from TypeScript sources using package versions pinned independently of the desktop client. Use Node.js 24 and run the following from this directory.

```sh
npm ci --workspaces=false
npm run build
python3 ../tests/test_d1_migrations.py
npm test
npm run test:staging
```

The build writes `dist/backend.mjs`. The staging command creates synthetic players with random credentials on the staging Worker. It exercises password login, access and refresh tokens, public and hidden tables, live seat counts, friend invitations and removal, profile visibility and deletion, wallet operations with play chips, two WebSockets, a showdown, a fold on the next hand, and logout. It uses no production accounts. The synthetic player rows remain in staging.

## Staging redeploy check

Run `npm run test:staging -- redeploy <target-version>` against the previous staging build. Use the first 12 hexadecimal characters of the new bundle SHA-256. Upload the tested bundle to staging as soon as the command prints `READY`. The probe creates three synthetic accounts and checks that a funded hand survives, the next hand starts, another player can sit and all chips are accounted for after leaving. Run `npm run test:staging` separately for the full acceptance suite.

## Release gate

Use Node 24 and Python 3. The local suite runs engine and storage tests, then starts an isolated Miniflare instance with the D1 migration sequence. It exercises the same clients as staging against the bundled Worker. No production traffic is sent by either test command.

The console module `console.mjs` ships directly from the tested commit. The release job uploads the bundled player ES module and its SHA-256 digest. On main, the deployment job checks the digest, verifies that main has not moved and runs `node deploy.cjs`. Provide `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` through the production environment's secrets. The Worker API token needs access to read and update the player and console Workers in both environments. Configure a separate `CLOUDFLARE_D1_API_TOKEN` with D1 access for the two bound databases. Only D1 requests use the database credential. A new release stops before any writes if this credential is missing. If a trusted operator already completed the staging and production rollout, the job checks the entire served module SHA-256 on both targets, repeats the general staging tests and health checks, and performs no additional staff provisioning, migrations or uploads. This verification path cannot promote a new version. Only the deployment step needs these secrets. The same immutable bytes must pass the staging health and integration checks before production is updated. Concurrent version changes or unexpected bindings stop deployment. A repeated upload of an already live digest leaves the Worker unchanged.

## Deployment compatibility

Both player Workers use Durable Object migration v7. The release applies additive D1 migrations through `0024_beta_feedback.sql` to staging, runs admin acceptance using short-lived staff identities, verifies their removal, and runs the general acceptance suite. Production receives the same migration and Worker only after staging passes. No production roles are seeded. See [staff operations](staff.md). The deployment helper uses the Cloudflare Workers API to preserve each target's bindings and secret values. Review this helper when adding a binding or migration.

Cloudflare received the same ES module for both environments with separate bindings. Production retains its original D1 database, sessions KV, existing Durable Objects, queue, analytics, encryption key, and two R2 bindings. Migration v7 adds the SQLite-backed `LobbyDirectory` under `LOBBY_COORDINATOR`. It uses no new D1 tables. See the [frontend guide](frontend.md) for endpoints, privacy defaults and limitations. JWT and wallet signing keys are Cloudflare secrets. Never restore the old public signing key.

Check live bindings before a future deployment. The historical Wrangler configuration is not a complete inventory. In particular, the account reported R2 disabled, the avatar bucket is unbound, and the two inherited R2 bindings have not been verified. The deployment preserves existing triggers and ensures the hourly operations and ten-minute reminder triggers exist. Do not reapply Durable Object migrations to existing namespaces. A rollback must preserve the new namespaces and secret bindings.

The cash tests verify play chips only. They cover heads-up play and a nine-seat table, unequal all-ins, partial calls, side pots, automatic settlement and reconnect expiry. See [frontend integration](frontend.md#cash-game-integration). Older builds do not understand the new seat holds or pending settlement journal. Drain funded seats before any downgrade to an older build.

## Phase 4B

The [operations runbook](phase-4b.md) covers migration 0013, the isolated Tail Workers, hourly snapshots and provider reconciliation. The [staff guide](staff.md) describes the admin-only dashboards and rate settings. Run staging acceptance with `node staging.cjs stage --profile` for aggregate client timings.

## Phase 4C

See [capacity, incident monitoring and recovery](phase-4c.md) and the [mobile reconnect protocol](frontend.md#phase-4c-mobile-recovery).

## Phase 4D

See [player safety and release controls](phase-4d.md) and [player endpoints](frontend.md#phase-4d-player-support-and-security).

See [Cloudflare Email Sending](email.md) for staging setup, delivery monitoring and cost reconciliation.

## Phase 5A

See the [player inbox and notification guide](phase-5a.md) for the lobby socket, read receipts, quiet mode, public seat alerts, administrator notices and delivery measurements.
