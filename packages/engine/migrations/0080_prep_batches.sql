-- A planned batch keeps its rounded inputs and its own copy of the recipe name, slot and
-- input text, so a later recipe revision, rename or label refresh changes nothing here.
-- The slot is stored by name: saving a day template deletes and reinserts its slots.
-- prep_day is the week's first day, also when that day has passed.
CREATE TABLE prep_batches (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  week_id INTEGER NOT NULL,
  recipe_id INTEGER NOT NULL,
  recipe_revision INTEGER NOT NULL CHECK (recipe_revision >= 1),
  recipe_name TEXT NOT NULL CHECK (length(trim(recipe_name)) > 0 AND length(recipe_name) <= 120),
  slot TEXT NOT NULL CHECK (length(trim(slot)) > 0 AND length(slot) <= 60),
  scale REAL NOT NULL CHECK (scale > 0),
  containers INTEGER NOT NULL CHECK (containers BETWEEN 1 AND 12),
  food_id INTEGER NOT NULL UNIQUE,
  prep_day TEXT NOT NULL CHECK (date(prep_day, '+0 days') IS NOT NULL AND date(prep_day, '+0 days') = prep_day),
  week_revision INTEGER NOT NULL CHECK (week_revision >= 1),
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) = 36 AND mutation_id = lower(mutation_id)),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  UNIQUE (user_id, id),
  UNIQUE (user_id, mutation_id),
  FOREIGN KEY (user_id, week_id) REFERENCES plan_weeks(user_id, id),
  FOREIGN KEY (user_id, recipe_id) REFERENCES recipes(user_id, id),
  FOREIGN KEY (user_id, food_id) REFERENCES foods(user_id, id)
) STRICT;
CREATE INDEX prep_batches_week ON prep_batches (user_id, week_id);
CREATE INDEX prep_batches_recipe ON prep_batches (user_id, recipe_id);

-- Grams are the rounded raw amount; servings are always set, converted from grams when needed.
CREATE TABLE prep_batch_inputs (
  user_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 39),
  food_id INTEGER,
  source_food_id INTEGER REFERENCES source_foods(id),
  grams REAL CHECK (grams IS NULL OR grams > 0),
  servings REAL NOT NULL CHECK (servings > 0),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 80),
  food_name TEXT NOT NULL CHECK (length(trim(food_name)) > 0),
  amount_text TEXT NOT NULL CHECK (length(trim(amount_text)) > 0),
  PRIMARY KEY (user_id, batch_id, position),
  FOREIGN KEY (user_id, batch_id) REFERENCES prep_batches(user_id, id),
  FOREIGN KEY (user_id, food_id) REFERENCES foods(user_id, id),
  CHECK ((food_id IS NULL) <> (source_food_id IS NULL))
) STRICT;
CREATE INDEX prep_batch_inputs_food ON prep_batch_inputs (user_id, food_id);
CREATE INDEX prep_batch_inputs_source_food ON prep_batch_inputs (source_food_id);

CREATE TABLE prep_containers (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 12),
  state TEXT NOT NULL DEFAULT 'planned_prep' CHECK (state IN ('planned_prep', 'fridge', 'frozen', 'eaten', 'discarded')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  UNIQUE (user_id, id),
  UNIQUE (batch_id, number),
  FOREIGN KEY (user_id, batch_id) REFERENCES prep_batches(user_id, id)
) STRICT;
