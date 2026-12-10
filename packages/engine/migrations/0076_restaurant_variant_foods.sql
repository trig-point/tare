-- One saved food per promoted item variant; the owner check goes through the item.
CREATE TABLE restaurant_variant_foods (
  user_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  variant TEXT NOT NULL,
  food_id INTEGER NOT NULL,
  PRIMARY KEY (item_id, variant),
  FOREIGN KEY (item_id, variant) REFERENCES restaurant_item_variants(item_id, variant) ON DELETE CASCADE,
  FOREIGN KEY (user_id, item_id) REFERENCES restaurant_items(user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, food_id) REFERENCES foods(user_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX restaurant_variant_foods_food ON restaurant_variant_foods(user_id, food_id);
