-- Published toppings of one item variant; the numbers are the full default amount.
CREATE TABLE restaurant_variant_toppings (
  user_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  variant TEXT NOT NULL,
  name TEXT NOT NULL,
  serving TEXT NOT NULL,
  kcal REAL NOT NULL CHECK (kcal >= 0),
  protein_g REAL CHECK (protein_g >= 0),
  carbs_g REAL CHECK (carbs_g >= 0),
  fat_g REAL CHECK (fat_g >= 0),
  provenance TEXT NOT NULL CHECK (provenance = 'published'),
  source_note TEXT NOT NULL,
  on_by_default INTEGER NOT NULL CHECK (on_by_default IN (0, 1)),
  PRIMARY KEY (item_id, variant, name),
  FOREIGN KEY (item_id, variant) REFERENCES restaurant_item_variants(item_id, variant) ON DELETE CASCADE,
  FOREIGN KEY (user_id, item_id) REFERENCES restaurant_items(user_id, id) ON DELETE CASCADE
) STRICT;
