-- Preserve existing account names and accelerate case-insensitive checks.
CREATE INDEX IF NOT EXISTS player_name_nocase ON players(username COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS player_email_nocase ON players(email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS session_expiration ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS staff_pending ON staff_audit(outcome,created);
CREATE TABLE IF NOT EXISTS auth_windows (
  bucket TEXT PRIMARY KEY, until_ms INTEGER NOT NULL, attempts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_expiry ON auth_windows(until_ms);
-- Recovery references stay private. The console receives timing and status only.
CREATE TABLE IF NOT EXISTS ops_recovery (
  day TEXT PRIMARY KEY, checked INTEGER, bookmark TEXT,
  verified INTEGER, wallet TEXT, directory TEXT, objects_checked INTEGER
);
