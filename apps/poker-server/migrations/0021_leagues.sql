CREATE TABLE IF NOT EXISTS club_templates (
 id TEXT PRIMARY KEY, club TEXT NOT NULL REFERENCES poker_clubs(id),
 name TEXT NOT NULL COLLATE NOCASE, settings TEXT NOT NULL, created INTEGER NOT NULL,
 UNIQUE(club,name), UNIQUE(club,id)
);
CREATE TABLE IF NOT EXISTS club_seasons (
 id TEXT PRIMARY KEY, club TEXT NOT NULL REFERENCES poker_clubs(id),
 league TEXT NOT NULL COLLATE NOCASE, name TEXT NOT NULL COLLATE NOCASE,
 template TEXT NOT NULL, rules TEXT NOT NULL, schedule TEXT NOT NULL,
 starts INTEGER NOT NULL, ends INTEGER NOT NULL, created INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('active','paused','finalized','archived')),
 finalized INTEGER, standings TEXT,
 FOREIGN KEY(club,template) REFERENCES club_templates(club,id),
 UNIQUE(club,league,name)
);
CREATE INDEX IF NOT EXISTS seasons_by_club ON club_seasons(club,created DESC);
CREATE TABLE IF NOT EXISTS league_events (
 room TEXT PRIMARY KEY, season TEXT NOT NULL REFERENCES club_seasons(id),
 starts INTEGER NOT NULL, due INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
 error TEXT, checked INTEGER, UNIQUE(season,starts)
);
CREATE INDEX IF NOT EXISTS league_due ON league_events(due) WHERE due IS NOT NULL;
