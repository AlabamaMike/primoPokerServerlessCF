-- The frozen standings remain the authority for season titles after archival.
CREATE INDEX IF NOT EXISTS season_champions ON club_seasons(
 json_extract(standings,'$[0].playerId'), finalized
) WHERE finalized IS NOT NULL;
