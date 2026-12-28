-- Separate from the original three-type notifications table.
CREATE TABLE IF NOT EXISTS inbox_settings (
  player TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  settings TEXT NOT NULL CHECK(json_valid(settings)), quiet_until INTEGER NOT NULL DEFAULT 0
);
-- next
CREATE TABLE IF NOT EXISTS player_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, player TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, event TEXT NOT NULL, actor TEXT, ref TEXT, detail TEXT,
  created INTEGER NOT NULL, seen INTEGER, UNIQUE(player, kind, event)
);
-- next
CREATE INDEX IF NOT EXISTS inbox_page ON player_inbox(player,id DESC);
-- next
CREATE INDEX IF NOT EXISTS inbox_unread ON player_inbox(player,seen,id);
-- next
CREATE INDEX IF NOT EXISTS inbox_retention ON player_inbox(created);
-- next
CREATE TABLE IF NOT EXISTS inbox_meter (
  hour INTEGER NOT NULL, outcome TEXT NOT NULL, volume INTEGER NOT NULL, PRIMARY KEY(hour,outcome)
);
-- next
CREATE TABLE IF NOT EXISTS inbox_announcements (
  request TEXT PRIMARY KEY, created INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, target TEXT
);
-- next
CREATE TABLE IF NOT EXISTS inbox_limits (
  player TEXT PRIMARY KEY, window INTEGER NOT NULL, attempts INTEGER NOT NULL
);
-- next
-- Friend events commit in the same transaction as the relationship change.
CREATE TRIGGER IF NOT EXISTS inbox_request AFTER INSERT ON friend_relationships
WHEN NEW.status='pending' BEGIN
  INSERT OR IGNORE INTO player_inbox(player,kind,event,actor,ref,created)
    SELECT NEW.receiver_id,'friend_request',NEW.id,NEW.sender_id,NEW.id,unixepoch()*1000
    WHERE coalesce((SELECT json_extract(settings,'$.social') FROM inbox_settings WHERE player=NEW.receiver_id),1);
END;
-- next
CREATE TRIGGER IF NOT EXISTS inbox_response AFTER UPDATE OF status ON friend_relationships
WHEN OLD.status='pending' AND NEW.status IN ('accepted','rejected') BEGIN
  DELETE FROM player_inbox WHERE player=NEW.receiver_id AND kind='friend_request' AND event=CAST(NEW.id AS TEXT);
  INSERT OR IGNORE INTO player_inbox(player,kind,event,actor,ref,created)
    SELECT NEW.sender_id,'friend_'||NEW.status,NEW.id,NEW.receiver_id,NEW.id,unixepoch()*1000
    WHERE coalesce((SELECT json_extract(settings,'$.social') FROM inbox_settings WHERE player=NEW.sender_id),1);
END;
-- next
CREATE TRIGGER IF NOT EXISTS inbox_withdraw AFTER DELETE ON friend_relationships BEGIN
  DELETE FROM player_inbox WHERE player=OLD.receiver_id AND kind='friend_request' AND event=CAST(OLD.id AS TEXT);
  DELETE FROM player_inbox WHERE kind='table_invite' AND
    ((player=OLD.receiver_id AND actor=OLD.sender_id) OR (player=OLD.sender_id AND actor=OLD.receiver_id));
END;
-- next
CREATE TRIGGER IF NOT EXISTS inbox_block AFTER INSERT ON block_list BEGIN
  DELETE FROM player_inbox WHERE (player=NEW.blocker_id AND actor=NEW.blocked_id)
    OR (player=NEW.blocked_id AND actor=NEW.blocker_id);
END;
-- next
CREATE TRIGGER IF NOT EXISTS inbox_volume AFTER INSERT ON player_inbox BEGIN
  INSERT INTO inbox_meter VALUES (unixepoch()/3600,NEW.kind,1)
    ON CONFLICT(hour,outcome) DO UPDATE SET volume=volume+1;
END;
