-- Staff membership is provisioned out of band by immutable player ID.
CREATE TABLE IF NOT EXISTS staff_roles (
  player_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin','moderator','finance','auditor')),
  expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS staff_audit (
  id TEXT PRIMARY KEY,
  created INTEGER NOT NULL,
  actor TEXT NOT NULL,
  role TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  reason TEXT NOT NULL,
  details TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pending','applied','rejected','read','denied')),
  result TEXT
);
CREATE INDEX IF NOT EXISTS staff_audit_order ON staff_audit(created DESC,id);
CREATE INDEX IF NOT EXISTS staff_audit_target ON staff_audit(target,created DESC,id);
CREATE INDEX IF NOT EXISTS restrictions_lookup ON moderation_actions(player_id,status,type,expires_at);
