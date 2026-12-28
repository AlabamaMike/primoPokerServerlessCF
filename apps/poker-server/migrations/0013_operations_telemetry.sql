-- Batched and sampled Tail Worker counters. No raw traces or identities.
CREATE TABLE IF NOT EXISTS ops_hour (
 hour INTEGER NOT NULL, release TEXT NOT NULL, workload TEXT NOT NULL,
 samples INTEGER NOT NULL, calls INTEGER NOT NULL, errors INTEGER NOT NULL,
 cpu REAL NOT NULL, elapsed REAL NOT NULL, slow INTEGER NOT NULL,
 peak REAL NOT NULL, updates INTEGER NOT NULL,
 PRIMARY KEY(hour,release,workload)
);
CREATE TABLE IF NOT EXISTS ops_meter (
 day TEXT PRIMARY KEY, collected INTEGER NOT NULL, usage TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ops_policy (
 effective TEXT PRIMARY KEY, settings TEXT NOT NULL, updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ops_snapshot (
 hour INTEGER PRIMARY KEY, created INTEGER NOT NULL, release TEXT NOT NULL,
 summary TEXT NOT NULL, alerts TEXT NOT NULL
);
