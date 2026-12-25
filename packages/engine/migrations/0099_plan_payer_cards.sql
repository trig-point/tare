-- The card each payer uses; no row means the account's default card. Keyed by the payer's name as
-- the engine compares it (trimmed, lower case), so an edit or a remove and re-add keeps the choice.
CREATE TABLE plan_payer_cards (
  user_id INTEGER NOT NULL REFERENCES users(id),
  payer_key TEXT NOT NULL CHECK (payer_key <> ''),
  -- Not a reference to plan_cards: a report replaces that list and the choice outlives it.
  card_id TEXT NOT NULL CHECK (length(card_id) BETWEEN 1 AND 128),
  -- Set once the person has been asked about the current absence of this card.
  asked INTEGER NOT NULL DEFAULT 0 CHECK (asked IN (0, 1)),
  PRIMARY KEY (user_id, payer_key)
) STRICT;

-- The card a claim was made with; null is the default card.
ALTER TABLE plan_order_claims ADD COLUMN card_id TEXT;
