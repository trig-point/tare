ALTER TABLE grocery_restore_nonce ADD COLUMN restored_at TEXT;

CREATE TABLE grocery_orders (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  issuer TEXT NOT NULL CHECK (issuer IN ('doordash', 'instacart')),
  source_order_id TEXT NOT NULL,
  placed_at TEXT,
  delivered_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  payload_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, issuer, source_order_id)
) STRICT;

CREATE TABLE grocery_order_lines (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES grocery_orders(id),
  source_line_id TEXT NOT NULL,
  name TEXT NOT NULL,
  issuer_product_id TEXT NOT NULL,
  barcode TEXT,
  pack_text TEXT NOT NULL,
  delivered_micros INTEGER NOT NULL CHECK (delivered_micros >= 0),
  purchased_date TEXT,
  state TEXT NOT NULL CHECK (state IN (
    'open', 'held', 'ignored', 'frozen', 'binding_pending', 'needs_attention', 'stocked'
  )),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (delivered_micros > 0 OR state IN ('open', 'held', 'ignored')),
  UNIQUE (order_id, source_line_id)
) STRICT;
