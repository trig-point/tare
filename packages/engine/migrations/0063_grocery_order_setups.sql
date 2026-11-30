CREATE TABLE grocery_staged_setups (
  id INTEGER PRIMARY KEY,
  line_id INTEGER NOT NULL UNIQUE REFERENCES grocery_order_lines(id) ON DELETE CASCADE,
  input TEXT NOT NULL CHECK (json_valid(input)),
  input_hash TEXT NOT NULL,
  order_revision_seen INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  restore_nonce TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (id, line_id, input_hash)
) STRICT;

CREATE TABLE grocery_line_attachments (
  id INTEGER PRIMARY KEY,
  line_id INTEGER NOT NULL UNIQUE REFERENCES grocery_order_lines(id) ON DELETE CASCADE,
  setup_id INTEGER NOT NULL,
  setup_hash TEXT NOT NULL,
  line_revision_seen INTEGER NOT NULL,
  stock_per_unit_micros INTEGER NOT NULL CHECK (stock_per_unit_micros > 0),
  shelf_life_days INTEGER CHECK (shelf_life_days BETWEEN 0 AND 3650),
  generation INTEGER NOT NULL,
  restore_nonce TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (setup_id, line_id, setup_hash) REFERENCES grocery_staged_setups(id, line_id, input_hash)
) STRICT;

ALTER TABLE grocery_order_lines ADD COLUMN scanned_barcode TEXT;
ALTER TABLE grocery_order_lines ADD COLUMN scanned_format TEXT
  CHECK (scanned_format IN ('upc_e', 'upc_a', 'ean_8', 'ean_13'));
ALTER TABLE grocery_order_lines ADD COLUMN scanned_revision INTEGER;
