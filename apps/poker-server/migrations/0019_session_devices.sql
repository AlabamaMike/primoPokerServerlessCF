CREATE TABLE IF NOT EXISTS session_devices (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  device TEXT NOT NULL,
  browser TEXT NOT NULL
);
