-- The card list the order driver last reported. No report row means never reported; a report row
-- with no cards means the account has none. Only the vendor's opaque id, a brand and four digits.
CREATE TABLE plan_card_reports (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  reported_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', reported_at, '+0 seconds') IS reported_at)
) STRICT;

CREATE TABLE plan_cards (
  user_id INTEGER NOT NULL REFERENCES plan_card_reports(user_id),
  card_id TEXT NOT NULL CHECK (length(card_id) BETWEEN 1 AND 128),
  -- No digit, so a card number can never be stored as a brand.
  brand TEXT NOT NULL CHECK (length(brand) BETWEEN 1 AND 20 AND brand NOT GLOB '*[0-9]*'),
  last_four TEXT NOT NULL CHECK (last_four GLOB '[0-9][0-9][0-9][0-9]'),
  PRIMARY KEY (user_id, card_id)
) STRICT;
