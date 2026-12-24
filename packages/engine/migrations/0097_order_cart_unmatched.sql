-- Planned grocery lines a cart leaves out. A cart with no rows, older ones included, has none.
CREATE TABLE plan_order_cart_unmatched (
  user_id INTEGER NOT NULL,
  cart_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 60),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  quantity TEXT NOT NULL CHECK (length(quantity) BETWEEN 1 AND 40),
  reason TEXT NOT NULL CHECK (reason IN ('no_match', 'several_matches', 'size_unclear', 'pack_too_large', 'sold_by_weight', 'refused_by_store')),
  PRIMARY KEY (cart_id, position),
  FOREIGN KEY (user_id, cart_id) REFERENCES plan_order_carts (user_id, id)
) STRICT;
