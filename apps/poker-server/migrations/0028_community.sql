CREATE TABLE IF NOT EXISTS friend_groups (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES players(id), name TEXT NOT NULL,
  created INTEGER NOT NULL, archived INTEGER
);
CREATE INDEX IF NOT EXISTS groups_owner ON friend_groups(owner,archived);
CREATE TABLE IF NOT EXISTS group_people (
  circle TEXT NOT NULL REFERENCES friend_groups(id), player TEXT NOT NULL REFERENCES players(id),
  ticket TEXT UNIQUE NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','player','viewer')),
  accepted INTEGER, PRIMARY KEY(circle,player)
);
CREATE INDEX IF NOT EXISTS group_participation ON group_people(player,accepted);
CREATE TABLE IF NOT EXISTS community_games (
  id TEXT PRIMARY KEY, series TEXT NOT NULL, organizer TEXT NOT NULL REFERENCES players(id),
  circle TEXT REFERENCES friend_groups(id), home TEXT REFERENCES poker_clubs(id),
  away TEXT REFERENCES poker_clubs(id), settings TEXT NOT NULL CHECK(json_valid(settings)),
  starts INTEGER NOT NULL, zone TEXT NOT NULL, created INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('proposed','scheduled','opening','open','cancelled','closed')),
  revision INTEGER NOT NULL DEFAULT 1, watermark INTEGER NOT NULL DEFAULT -1, summary TEXT,
  CHECK((home IS NULL)<>(circle IS NULL)), CHECK(away IS NULL OR (home IS NOT NULL AND away<>home))
);
CREATE INDEX IF NOT EXISTS game_circle ON community_games(circle,state,starts);
CREATE INDEX IF NOT EXISTS game_home ON community_games(home,state,starts);
CREATE INDEX IF NOT EXISTS game_away ON community_games(away,state,starts);
CREATE INDEX IF NOT EXISTS game_author ON community_games(organizer,created);
DROP VIEW IF EXISTS community_access;
CREATE VIEW community_access AS
 SELECT g.id room,m.player,m.role,NULL side FROM community_games g
 JOIN friend_groups f ON f.id=g.circle JOIN group_people m ON m.circle=f.id
 WHERE f.archived IS NULL AND m.accepted IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM block_list b WHERE (b.blocker_id=f.owner AND b.blocked_id=m.player)
 OR (b.blocker_id=m.player AND b.blocked_id=f.owner))
 UNION ALL
 SELECT g.id,m.player,m.role,m.club FROM community_games g
 JOIN poker_clubs h ON h.id=g.home AND h.status='active'
 LEFT JOIN poker_clubs a ON a.id=g.away
 JOIN club_members m ON (m.club=g.home OR m.club=g.away)
 WHERE m.state='active' AND (g.away IS NULL OR a.status='active');
