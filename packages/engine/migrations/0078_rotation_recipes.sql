CREATE TABLE recipes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 120),
  slot TEXT NOT NULL CHECK (length(trim(slot)) > 0 AND length(slot) <= 60),
  containers INTEGER NOT NULL CHECK (containers BETWEEN 1 AND 12),
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'approved', 'dropped')),
  dropped_from TEXT CHECK (dropped_from IN ('draft', 'approved')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  change_note TEXT CHECK (change_note IS NULL OR length(change_note) BETWEEN 1 AND 500),
  grocy_recipe_id INTEGER CHECK (grocy_recipe_id IS NULL OR grocy_recipe_id > 0),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 seconds') IS updated_at),
  CHECK ((state = 'dropped') = (dropped_from IS NOT NULL)),
  UNIQUE (user_id, id)
) STRICT;
CREATE UNIQUE INDEX recipes_user_name ON recipes (user_id, lower(name));

-- An input is raw grams or servings of the food's own serving, never a cooked weight.
CREATE TABLE recipe_inputs (
  user_id INTEGER NOT NULL,
  recipe_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 39),
  food_id INTEGER,
  source_food_id INTEGER REFERENCES source_foods(id),
  grams REAL CHECK (grams IS NULL OR grams > 0),
  servings REAL CHECK (servings IS NULL OR servings > 0),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 80),
  PRIMARY KEY (user_id, recipe_id, position),
  FOREIGN KEY (user_id, recipe_id) REFERENCES recipes(user_id, id),
  FOREIGN KEY (user_id, food_id) REFERENCES foods(user_id, id),
  CHECK ((food_id IS NULL) <> (source_food_id IS NULL)),
  CHECK ((grams IS NULL) <> (servings IS NULL))
) STRICT;
CREATE INDEX recipe_inputs_food ON recipe_inputs (user_id, food_id);
CREATE INDEX recipe_inputs_source_food ON recipe_inputs (source_food_id);
