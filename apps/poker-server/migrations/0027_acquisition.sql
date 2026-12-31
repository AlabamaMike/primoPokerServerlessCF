-- All balances stay in the wallet Durable Object. Reserve one immutable
-- award per player and normalized mailbox before sending any credits.
CREATE TABLE IF NOT EXISTS promo_campaigns (
  code TEXT PRIMARY KEY, title TEXT NOT NULL,
  starts INTEGER NOT NULL, ends INTEGER NOT NULL CHECK(ends>starts),
  welcome INTEGER NOT NULL CHECK(welcome BETWEEN 1 AND 2000),
  bonus INTEGER NOT NULL CHECK(bonus BETWEEN 0 AND 2000),
  capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 10000),
  per_sponsor INTEGER NOT NULL CHECK(per_sponsor BETWEEN 1 AND 50),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, last_edit TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS promo_dates ON promo_campaigns(ends,starts);
CREATE TABLE IF NOT EXISTS referral_codes (
  owner TEXT PRIMARY KEY REFERENCES players(id),
  code TEXT UNIQUE NOT NULL, mailbox TEXT NOT NULL UNIQUE, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS acquisitions (
  player TEXT PRIMARY KEY REFERENCES players(id),
  sponsor TEXT REFERENCES referral_codes(owner),
  campaign TEXT REFERENCES promo_campaigns(code),
  mailbox TEXT NOT NULL, joined INTEGER NOT NULL,
  CHECK(sponsor IS NOT NULL OR campaign IS NOT NULL),
  CHECK(player<>sponsor)
);
CREATE INDEX IF NOT EXISTS acquisition_campaign ON acquisitions(campaign,joined);
CREATE INDEX IF NOT EXISTS acquisition_sponsor ON acquisitions(sponsor,joined);
CREATE INDEX IF NOT EXISTS acquisition_time ON acquisitions(joined);
CREATE TABLE IF NOT EXISTS promo_awards (
  player TEXT PRIMARY KEY REFERENCES acquisitions(player),
  mailbox TEXT UNIQUE NOT NULL,
  campaign TEXT NOT NULL REFERENCES promo_campaigns(code),
  sponsor TEXT REFERENCES referral_codes(owner),
  welcome INTEGER NOT NULL CHECK(welcome BETWEEN 1 AND 2000),
  bonus INTEGER NOT NULL CHECK(bonus BETWEEN 0 AND 2000),
  reserved INTEGER NOT NULL, paid INTEGER,
  welcome_tx TEXT UNIQUE, bonus_tx TEXT UNIQUE,
  CHECK(player<>sponsor),
  CHECK(bonus=0 OR sponsor IS NOT NULL),
  CHECK((paid IS NULL AND welcome_tx IS NULL AND bonus_tx IS NULL) OR
    (paid IS NOT NULL AND welcome_tx IS NOT NULL AND (bonus=0 OR bonus_tx IS NOT NULL)))
);
CREATE INDEX IF NOT EXISTS promo_quota ON promo_awards(campaign,sponsor);
CREATE INDEX IF NOT EXISTS promo_sponsor ON promo_awards(sponsor,paid);
CREATE INDEX IF NOT EXISTS promo_retry ON promo_awards(reserved) WHERE paid IS NULL;
