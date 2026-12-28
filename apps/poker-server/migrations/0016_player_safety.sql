CREATE TABLE IF NOT EXISTS support_cases (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES players(id),
  kind TEXT NOT NULL CHECK(kind IN ('support','report','appeal','investigation')),
  subject TEXT NOT NULL, target TEXT, game TEXT, created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS case_owner ON support_cases(owner,created DESC);
CREATE INDEX IF NOT EXISTS case_target ON support_cases(target,created DESC);
CREATE TABLE IF NOT EXISTS case_events (
  ticket TEXT NOT NULL REFERENCES support_cases(id), revision INTEGER NOT NULL,
  created INTEGER NOT NULL, staff TEXT, assignee TEXT, state TEXT NOT NULL,
  message TEXT NOT NULL, internal INTEGER NOT NULL, PRIMARY KEY(ticket,revision)
);
CREATE INDEX IF NOT EXISTS case_time ON case_events(created DESC);
CREATE TABLE IF NOT EXISTS staff_mfa (
  staff TEXT PRIMARY KEY REFERENCES staff_accounts(id) ON DELETE CASCADE,
  secret TEXT NOT NULL, started INTEGER NOT NULL, last_step INTEGER
);
CREATE TABLE IF NOT EXISTS player_security (
  player TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  verified_email TEXT, recovery_hash TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS security_codes (
  player TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL, email TEXT NOT NULL, digest TEXT UNIQUE NOT NULL,
  expires INTEGER NOT NULL, PRIMARY KEY(player,purpose)
);
CREATE INDEX IF NOT EXISTS code_expiry ON security_codes(expires);
CREATE INDEX IF NOT EXISTS player_sessions ON sessions(player_id,expires_at);
CREATE INDEX IF NOT EXISTS restriction_history ON staff_restrictions(player_id,applied_at DESC);
