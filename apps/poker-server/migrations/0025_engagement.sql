CREATE TABLE IF NOT EXISTS engagement_preferences (
  player TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  goal_days INTEGER CHECK (goal_days IS NULL OR (typeof(goal_days)='integer' AND goal_days BETWEEN 1 AND 7)),
  next_recap INTEGER CHECK (next_recap IS NULL OR (typeof(next_recap)='integer' AND next_recap > 0))
);
CREATE INDEX IF NOT EXISTS engagement_due ON engagement_preferences(next_recap,player)
  WHERE next_recap IS NOT NULL;
