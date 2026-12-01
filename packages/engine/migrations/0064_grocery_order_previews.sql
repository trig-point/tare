CREATE TABLE grocery_order_previews (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES grocery_orders(id),
  order_revision INTEGER NOT NULL CHECK (order_revision > 0),
  selected TEXT NOT NULL CHECK (json_valid(selected)),
  snapshot_hash TEXT NOT NULL,
  plans TEXT NOT NULL CHECK (json_valid(plans)),
  waiting TEXT NOT NULL CHECK (json_valid(waiting)),
  generation INTEGER NOT NULL,
  restore_nonce TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'superseded', 'consumed')),
  created_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX grocery_order_previews_active
  ON grocery_order_previews (order_id, order_revision) WHERE state = 'active';
