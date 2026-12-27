-- The historical game_players table references games.id, but the game
-- primary key is games.game_id. Rebuild the child with foreign keys on.
CREATE TABLE game_players_fixed (
  game_id TEXT NOT NULL REFERENCES games(game_id),
  player_id TEXT NOT NULL REFERENCES players(id),
  seat_number INTEGER NOT NULL,
  chip_count INTEGER NOT NULL,
  hole_cards TEXT,
  current_bet INTEGER NOT NULL DEFAULT 0,
  has_folded BOOLEAN NOT NULL DEFAULT FALSE,
  is_all_in BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (game_id, player_id)
);

INSERT INTO game_players_fixed (
  game_id, player_id, seat_number, chip_count, hole_cards, current_bet, has_folded, is_all_in
)
SELECT game_id, player_id, seat_number, chip_count, hole_cards, current_bet, has_folded, is_all_in
FROM game_players;

DROP TABLE game_players;
ALTER TABLE game_players_fixed RENAME TO game_players;
