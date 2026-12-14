-- A cart is an immutable row; one cart per intent is current (cleared_at is null). A changed cart
-- is a new row, so the claimed cart survives a cart_changed report and an allowance never carries over.
-- The restaurant variant may be the empty string, which is the item itself (0075).
CREATE TABLE plan_order_carts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  intent_id INTEGER NOT NULL,
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents BETWEEN 0 AND 1000000),
  tip_cents INTEGER NOT NULL CHECK (tip_cents BETWEEN 0 AND 1000000),
  total_cents INTEGER NOT NULL CHECK (total_cents BETWEEN 0 AND 1000000),
  restaurant_item_id INTEGER,
  restaurant_variant TEXT,
  over_limit_reason TEXT CHECK (over_limit_reason IS NULL OR length(over_limit_reason) BETWEEN 1 AND 200),
  approved_out_of_pocket_cents INTEGER CHECK (approved_out_of_pocket_cents IS NULL OR approved_out_of_pocket_cents BETWEEN 0 AND 1000000),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  cleared_at TEXT CHECK (cleared_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', cleared_at, '+0 seconds') IS cleared_at),
  CHECK ((restaurant_item_id IS NULL) = (restaurant_variant IS NULL)),
  UNIQUE (user_id, id),
  UNIQUE (user_id, intent_id, id),
  FOREIGN KEY (user_id, intent_id) REFERENCES plan_order_intents (user_id, id),
  FOREIGN KEY (user_id, restaurant_item_id) REFERENCES restaurant_items (user_id, id),
  FOREIGN KEY (restaurant_item_id, restaurant_variant) REFERENCES restaurant_item_variants (item_id, variant)
) STRICT;
CREATE UNIQUE INDEX plan_order_carts_current ON plan_order_carts (user_id, intent_id) WHERE cleared_at IS NULL;

-- Positions count from 1. There is no total = subtotal + tip check: tax and fees sit between them.
CREATE TABLE plan_order_cart_items (
  user_id INTEGER NOT NULL,
  cart_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 60),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  quantity TEXT NOT NULL CHECK (length(quantity) BETWEEN 1 AND 40),
  price_cents INTEGER NOT NULL CHECK (price_cents BETWEEN 0 AND 1000000),
  PRIMARY KEY (cart_id, position),
  FOREIGN KEY (user_id, cart_id) REFERENCES plan_order_carts (user_id, id)
) STRICT;

-- One claim per checkout attempt. The driver's result and the person's resolution sit in separate
-- columns, so a resolve never overwrites what the driver reported. The receipt columns hold what the
-- claim handed the driver. The partial index lets only one claim per intent hold the placement.
CREATE TABLE plan_order_claims (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  intent_id INTEGER NOT NULL,
  cart_id INTEGER NOT NULL,
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) = 36 AND mutation_id = lower(mutation_id)),
  payer_label TEXT NOT NULL CHECK (length(payer_label) BETWEEN 1 AND 40),
  delivery_label TEXT NOT NULL CHECK (delivery_label IN ('work', 'home')),
  tip_percent REAL NOT NULL CHECK (tip_percent BETWEEN 0 AND 100),
  window_end TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', window_end, '+0 seconds') IS window_end),
  claimed_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', claimed_at, '+0 seconds') IS claimed_at),
  result_kind TEXT CHECK (result_kind IS NULL OR result_kind IN ('placed', 'failed', 'cart_changed')),
  result_total_cents INTEGER CHECK (result_total_cents IS NULL OR result_total_cents BETWEEN 0 AND 1000000),
  result_out_of_pocket_cents INTEGER CHECK (result_out_of_pocket_cents IS NULL OR result_out_of_pocket_cents BETWEEN 0 AND 1000000),
  overage_cents INTEGER CHECK (overage_cents IS NULL OR overage_cents BETWEEN 0 AND 1000000),
  external_order_id TEXT CHECK (external_order_id IS NULL OR length(external_order_id) BETWEEN 1 AND 120),
  failure_reason TEXT CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 200),
  result_at TEXT CHECK (result_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', result_at, '+0 seconds') IS result_at),
  resolution TEXT CHECK (resolution IS NULL OR resolution IN ('placed', 'not_placed', 'abandoned')),
  resolved_total_cents INTEGER CHECK (resolved_total_cents IS NULL OR resolved_total_cents BETWEEN 0 AND 1000000),
  resolved_at TEXT CHECK (resolved_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', resolved_at, '+0 seconds') IS resolved_at),
  resolve_mutation_id TEXT CHECK (resolve_mutation_id IS NULL OR (length(resolve_mutation_id) = 36 AND resolve_mutation_id = lower(resolve_mutation_id))),
  CHECK ((result_kind IS NULL) = (result_at IS NULL)),
  CHECK (result_kind IS NOT NULL OR (result_total_cents IS NULL AND result_out_of_pocket_cents IS NULL AND overage_cents IS NULL AND external_order_id IS NULL AND failure_reason IS NULL)),
  CHECK (result_kind IS NOT 'placed' OR (result_total_cents IS NOT NULL AND result_out_of_pocket_cents IS NOT NULL AND overage_cents IS NOT NULL AND external_order_id IS NOT NULL)),
  CHECK (result_kind IS NOT 'failed' OR failure_reason IS NOT NULL),
  CHECK ((resolution IS NULL) = (resolved_at IS NULL)),
  CHECK ((resolution IS 'placed') = (resolved_total_cents IS NOT NULL)),
  CHECK (resolve_mutation_id IS NULL OR resolution IS NOT NULL),
  UNIQUE (user_id, id),
  UNIQUE (user_id, mutation_id),
  FOREIGN KEY (user_id, intent_id, cart_id) REFERENCES plan_order_carts (user_id, intent_id, id)
) STRICT;
CREATE INDEX plan_order_claims_intent ON plan_order_claims (user_id, intent_id);
CREATE UNIQUE INDEX plan_order_claims_resolve_mutation ON plan_order_claims (user_id, resolve_mutation_id) WHERE resolve_mutation_id IS NOT NULL;
CREATE UNIQUE INDEX plan_order_claims_placement ON plan_order_claims (user_id, intent_id) WHERE result_kind = 'placed' OR resolution = 'placed';
