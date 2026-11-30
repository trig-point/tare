CREATE TABLE grocery_mappings (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES grocery_requests(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  restore_nonce TEXT NOT NULL,
  mapping_key TEXT NOT NULL,
  food_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL CHECK (product_id > 0),
  stock_unit_id INTEGER NOT NULL CHECK (stock_unit_id > 0),
  quantity_per_serving REAL NOT NULL CHECK (quantity_per_serving > 0),
  details TEXT NOT NULL CHECK (json_valid(details)),
  UNIQUE (request_id, mapping_key),
  FOREIGN KEY (user_id, food_id) REFERENCES foods(user_id, id)
) STRICT;

CREATE INDEX grocery_mapping_lookup ON grocery_mappings(user_id, mapping_key, id DESC);
