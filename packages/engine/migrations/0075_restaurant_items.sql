CREATE TABLE restaurants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  UNIQUE (user_id, id),
  UNIQUE (user_id, source, source_id)
) STRICT;

CREATE TABLE restaurant_distances (
  user_id INTEGER NOT NULL,
  restaurant_id INTEGER NOT NULL,
  place TEXT NOT NULL,
  miles REAL NOT NULL CHECK (miles >= 0),
  PRIMARY KEY (restaurant_id, place),
  FOREIGN KEY (user_id, restaurant_id) REFERENCES restaurants(user_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE restaurant_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  restaurant_id INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  category TEXT,
  first_seen TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', first_seen, '+0 seconds') IS first_seen),
  last_seen TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_seen, '+0 seconds') IS last_seen),
  gone_at TEXT CHECK (gone_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', gone_at, '+0 seconds') IS gone_at),
  UNIQUE (user_id, id),
  UNIQUE (restaurant_id, source_id),
  FOREIGN KEY (user_id, restaurant_id) REFERENCES restaurants(user_id, id) ON DELETE CASCADE
) STRICT;

-- The empty variant is the item itself. Price and nutrition share a row so a size keeps its own pair.
CREATE TABLE restaurant_item_variants (
  user_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  variant TEXT NOT NULL,
  price_cents INTEGER CHECK (price_cents IS NULL OR price_cents >= 0),
  kcal REAL CHECK (kcal IS NULL OR kcal >= 0),
  kcal_low REAL CHECK (kcal_low IS NULL OR kcal_low >= 0),
  kcal_high REAL CHECK (kcal_high IS NULL OR kcal_high >= 0),
  protein_g REAL CHECK (protein_g IS NULL OR protein_g >= 0),
  carbs_g REAL CHECK (carbs_g IS NULL OR carbs_g >= 0),
  fat_g REAL CHECK (fat_g IS NULL OR fat_g >= 0),
  fiber_g REAL CHECK (fiber_g IS NULL OR fiber_g >= 0),
  provenance TEXT CHECK (provenance IS NULL OR provenance IN ('measured', 'published', 'estimated')),
  source_note TEXT,
  nutrition_updated_at TEXT CHECK (nutrition_updated_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', nutrition_updated_at, '+0 seconds') IS nutrition_updated_at),
  gone_at TEXT CHECK (gone_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', gone_at, '+0 seconds') IS gone_at),
  PRIMARY KEY (item_id, variant),
  FOREIGN KEY (user_id, item_id) REFERENCES restaurant_items(user_id, id) ON DELETE CASCADE,
  CHECK ((kcal IS NULL) = (provenance IS NULL)),
  CHECK ((kcal IS NULL) = (nutrition_updated_at IS NULL)),
  CHECK ((kcal_low IS NULL) = (kcal_high IS NULL)),
  CHECK (kcal_low IS NULL OR (kcal IS NOT NULL AND kcal_low <= kcal AND kcal <= kcal_high))
) STRICT;
