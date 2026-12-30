-- Free text stays in the existing support system.
CREATE TABLE IF NOT EXISTS beta_feedback (
  ticket TEXT PRIMARY KEY REFERENCES support_cases(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK(category IN ('bug','idea','experience')),
  area TEXT NOT NULL CHECK(area IN ('lobby','table','tournament','club','wallet','account','other')),
  rating INTEGER CHECK(rating BETWEEN 1 AND 5),
  release TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_time ON beta_feedback(created);
