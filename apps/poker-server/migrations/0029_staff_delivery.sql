-- Contact details belong exclusively to a dedicated administrator.
CREATE TABLE IF NOT EXISTS ops_contacts (
 staff TEXT PRIMARY KEY REFERENCES staff_accounts(id) ON DELETE CASCADE,
 address TEXT NOT NULL UNIQUE COLLATE NOCASE,
 digest TEXT, requested INTEGER NOT NULL, verified INTEGER
);
CREATE TABLE IF NOT EXISTS ops_dispatch (
 staff TEXT NOT NULL REFERENCES ops_contacts(staff) ON DELETE CASCADE,
 event TEXT NOT NULL, topic TEXT NOT NULL, stamp INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('incident','recovery','summary')),
 message TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
 attempts INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL,
 PRIMARY KEY(staff,event)
);
CREATE INDEX IF NOT EXISTS dispatch_latest ON ops_dispatch(staff,topic,stamp DESC);
CREATE INDEX IF NOT EXISTS dispatch_queue ON ops_dispatch(state,updated);
