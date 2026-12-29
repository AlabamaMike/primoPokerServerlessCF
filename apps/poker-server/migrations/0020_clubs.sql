CREATE TABLE IF NOT EXISTS poker_clubs (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
 code TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('active','suspended','archived')),
 created INTEGER NOT NULL, revision INTEGER NOT NULL, stamp TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS club_members (
 club TEXT NOT NULL REFERENCES poker_clubs(id), player TEXT NOT NULL REFERENCES players(id),
 role TEXT NOT NULL CHECK(role IN ('owner','manager','moderator','member')),
 state TEXT NOT NULL CHECK(state IN ('active','invited','pending','banned')),
 updated INTEGER NOT NULL, PRIMARY KEY(club,player)
);
CREATE UNIQUE INDEX IF NOT EXISTS club_owner ON club_members(club) WHERE role='owner';
CREATE INDEX IF NOT EXISTS clubs_by_player ON club_members(player,state);
CREATE TABLE IF NOT EXISTS club_audit (
 id TEXT PRIMARY KEY, club TEXT NOT NULL REFERENCES poker_clubs(id), actor TEXT NOT NULL,
 action TEXT NOT NULL, target TEXT, created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS club_log ON club_audit(club,created DESC);
CREATE TABLE IF NOT EXISTS club_reports (
 id TEXT PRIMARY KEY, club TEXT NOT NULL REFERENCES poker_clubs(id), reporter TEXT NOT NULL REFERENCES players(id),
 message TEXT NOT NULL, created INTEGER NOT NULL, resolved INTEGER, resolution TEXT
);
CREATE INDEX IF NOT EXISTS club_reports_by_club ON club_reports(club,resolved,created DESC);
CREATE TABLE IF NOT EXISTS club_rooms (
 room TEXT PRIMARY KEY, club TEXT NOT NULL REFERENCES poker_clubs(id), creator TEXT NOT NULL,
 created INTEGER NOT NULL, closed INTEGER, revision INTEGER NOT NULL DEFAULT 0, summary TEXT
);
CREATE INDEX IF NOT EXISTS club_rooms_status ON club_rooms(club,closed,created);
CREATE TABLE IF NOT EXISTS club_limits (
 player TEXT PRIMARY KEY, minute_bucket INTEGER NOT NULL, attempts INTEGER NOT NULL
);
