CREATE TABLE IF NOT EXISTS mail_events (
  hour INTEGER NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL,
  volume INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(hour,kind,outcome)
);
CREATE TABLE IF NOT EXISTS mail_preferences (
  player TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  address TEXT NOT NULL, support INTEGER NOT NULL, tournaments INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_guard (
  bucket TEXT PRIMARY KEY, expires INTEGER NOT NULL, attempts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_guard_expiry ON mail_guard(expires);
CREATE TABLE IF NOT EXISTS mail_provider (
  day TEXT PRIMARY KEY, collected INTEGER NOT NULL, summary TEXT NOT NULL
);
