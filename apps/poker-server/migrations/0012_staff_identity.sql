-- Never promote an existing player or copy a legacy staff_roles grant.
CREATE TABLE IF NOT EXISTS staff_accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  key_hash TEXT NOT NULL UNIQUE CHECK(length(key_hash)=64),
  role TEXT NOT NULL CHECK(role IN ('admin','moderator','finance','auditor')),
  expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES staff_accounts(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_expiry ON staff_sessions(expires_at);
CREATE INDEX IF NOT EXISTS staff_session_account ON staff_sessions(staff_id);

-- Legacy moderation_actions requires a player as actor. Keep those records
-- enforceable alongside new staff actions, including after staff offboarding.
CREATE TABLE IF NOT EXISTS staff_restrictions (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  type TEXT NOT NULL CHECK(type IN ('MUTE','BAN')),
  reason TEXT NOT NULL,
  applied_by TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','REVOKED'))
);
CREATE INDEX IF NOT EXISTS staff_restrictions_lookup ON staff_restrictions(player_id,status,type,expires_at);
CREATE VIEW IF NOT EXISTS account_restrictions AS
  SELECT id,player_id,type,reason,applied_at,expires_at,status FROM moderation_actions
  UNION ALL
  SELECT id,player_id,type,reason,applied_at,expires_at,status FROM staff_restrictions;
