-- Written by the release job only after successful checks in the target environment.
CREATE TABLE IF NOT EXISTS launch_proofs (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, version TEXT NOT NULL,
  verified INTEGER NOT NULL, run TEXT NOT NULL, evidence TEXT NOT NULL CHECK(json_valid(evidence))
);
CREATE TABLE IF NOT EXISTS launch_reviews (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
  actor TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('hold','ready')),
  reason TEXT NOT NULL, version TEXT NOT NULL, policyRevision INTEGER NOT NULL,
  proof TEXT, checklist TEXT NOT NULL CHECK(json_valid(checklist)),
  evidence TEXT NOT NULL CHECK(json_valid(evidence))
);
