-- One complete, replaceable account summary. No invoice identifiers or URLs.
CREATE TABLE IF NOT EXISTS ops_billing (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  collected INTEGER NOT NULL,
  months TEXT NOT NULL CHECK (json_valid(months))
);
