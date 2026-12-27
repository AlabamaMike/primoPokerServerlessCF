-- Migration: Social Features
-- Description: Add tables for friends list, player notes, blocking, and player search functionality

-- Friend relationships table (bidirectional)
CREATE TABLE IF NOT EXISTS friend_relationships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id TEXT NOT NULL,
    receiver_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'rejected')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(sender_id, receiver_id),
    FOREIGN KEY (sender_id) REFERENCES players(id) ON DELETE CASCADE,
    FOREIGN KEY (receiver_id) REFERENCES players(id) ON DELETE CASCADE
);

-- Index for faster friend queries
CREATE INDEX idx_friend_relationships_sender ON friend_relationships(sender_id, status);
CREATE INDEX idx_friend_relationships_receiver ON friend_relationships(receiver_id, status);

-- Player notes table (private notes about other players)
CREATE TABLE IF NOT EXISTS player_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author_id TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(author_id, subject_id),
    FOREIGN KEY (author_id) REFERENCES players(id) ON DELETE CASCADE,
    FOREIGN KEY (subject_id) REFERENCES players(id) ON DELETE CASCADE
);

-- Index for faster note queries
CREATE INDEX idx_player_notes_author ON player_notes(author_id);
CREATE INDEX idx_player_notes_subject ON player_notes(subject_id);

-- Block list table
CREATE TABLE IF NOT EXISTS block_list (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    blocker_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(blocker_id, blocked_id),
    FOREIGN KEY (blocker_id) REFERENCES players(id) ON DELETE CASCADE,
    FOREIGN KEY (blocked_id) REFERENCES players(id) ON DELETE CASCADE
);

-- Index for faster block queries
CREATE INDEX idx_block_list_blocker ON block_list(blocker_id);
CREATE INDEX idx_block_list_blocked ON block_list(blocked_id);

-- Player online status tracking
CREATE TABLE IF NOT EXISTS player_online_status (
    player_id TEXT PRIMARY KEY,
    is_online BOOLEAN NOT NULL DEFAULT FALSE,
    last_seen TEXT NOT NULL DEFAULT (datetime('now')),
    current_table_id TEXT,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
);

-- Index for online status queries
CREATE INDEX idx_player_online_status ON player_online_status(is_online, last_seen);

-- Friend request notifications table
CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('friend_request', 'friend_accepted', 'friend_rejected')),
    sender_id TEXT NOT NULL,
    message TEXT,
    is_read BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (recipient_id) REFERENCES players(id) ON DELETE CASCADE,
    FOREIGN KEY (sender_id) REFERENCES players(id) ON DELETE CASCADE
);

-- Index for notification queries
CREATE INDEX idx_notifications_recipient ON notifications(recipient_id, is_read);
CREATE INDEX idx_notifications_created ON notifications(created_at);

-- Search notes by author and join players for the current username. Avoid
-- FTS5 virtual tables here because Wrangler 4.40 cannot export them.
