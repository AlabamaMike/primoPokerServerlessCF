CREATE TABLE IF NOT EXISTS launch_revisions (
  revision INTEGER PRIMARY KEY, policy TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS launch_invites (
  id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, cohort TEXT NOT NULL, max_uses INTEGER NOT NULL,
  expires INTEGER NOT NULL, created INTEGER NOT NULL, revoked INTEGER
);
CREATE TABLE IF NOT EXISTS launch_redemptions (
  player TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  invite TEXT NOT NULL REFERENCES launch_invites(id), redeemed INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invite_uses ON launch_redemptions(invite, redeemed);
CREATE TABLE IF NOT EXISTS launch_seats (
  hold TEXT PRIMARY KEY, player TEXT NOT NULL, room TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS launch_players ON launch_seats(player);
CREATE INDEX IF NOT EXISTS launch_registered ON players(created_at);
