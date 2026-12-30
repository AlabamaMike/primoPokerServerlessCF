# Phase 6E · Scaling and Cloudflare usage

## Release sequence and rollback

1. Deploy the compatibility build through the normal staging gate. It reads both layouts and writes the original snapshot until the first incremental commit. Build `5459e2724104` is the oldest safe rollback target. Later compatible releases carry the `WALLET_LAYOUT=2` binding. The upload checks the immutable version receiving traffic before accepting it as a rollback target.
2. Only after verifying that build on both environments, enable incremental writes. Use the same staged upgrade with a funded hand in flight and verify the ledger after settlement. No D1 schema change or bulk conversion is required.
3. Once incremental writes have begun, roll back only to a build that reads both formats. **Never restore the original Worker or delete the new keys.** The original snapshot no longer reflects all activity. If the version or row counts disagree, stop wallet traffic and investigate before recovery. D1 Time Travel does not restore Durable Objects.

The wallet reads the original snapshot once on startup. It overlays account rows in pages of 32, checks the base transaction count and account totals, and fails closed on inconsistent data. An incremental commit writes changed accounts, ledger totals and operation receipts atomically. Each account contains its balance, outstanding holds, bounded transaction history and recent daily limits. Older untouched accounts remain in the original snapshot. That snapshot costs storage while retained. Cold starts still scale with ledger size. The change targets serialization and CPU on repeated wallet operations.

Single-hand history reads now use the existing composite key on player and game. The paged history still uses the recent deals index. The query plan test covers 5,000 hands and checks ownership, expiry, filters and removal of private decision times.

An ordinary action that leaves a hand running now commits the table and its next alarm once before acknowledging the action. Settlement, activity retries, payouts, dealing and moves between tournament tables retain their recovery checkpoints.

## Measuring the change

Run these commands from this directory with Node 24 after installing release dependencies and building the Worker.

- `node --test wallet-restart.test.cjs cash.test.cjs` exercises a persistent local SQLite wallet through activation and rollback and checks each live turn across restarts.
- `node capacity.cjs active 12 10` exercises the original funded baseline. The last two arguments select 2–40 rounds and 1–40 concurrent two-player tables. The only target is the staging Worker. Each hand buys in, raises, folds, settles, checks both balances and reconnects. The run fails on incomplete hands, lost sockets, exposed cards, outstanding holds, chip imbalance or failed session cleanup.
- `node capacity.cjs 100` exercises a separate mixed player and spectator ramp. The optional 500 and 1000 tiers create more test accounts. Use them deliberately.

The activation gate runs the original baseline, then `node capacity.cjs active 12 25` (50 funded players and 300 hands), then the 100-socket mixed run. Compare equal workloads before increasing concurrency. Record completed hands, elapsed play time and p50/p95 for joins, leaves, payout and reconnect. Use the operations dashboard to compare wallet CPU per call. Use the local snapshot test to count writes per live turn. The observer update count measures telemetry batches only. Keep staging and production separate. Sampled CPU and serialized byte counts are indicators. Check actual Cloudflare metering, allowances and billing after reconciliation before claiming savings. Smaller payloads can involve more keys per wallet operation.

The next milestone, Phase 6F, covers disaster recovery exercises, security review and launch validation.
