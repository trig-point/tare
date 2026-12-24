-- Per-serving values of an entry logged with a topping left off or halved, so a servings edit does not return to the saved food.
CREATE TABLE intake_topping_changes (
  user_id INTEGER NOT NULL,
  intake_id INTEGER NOT NULL,
  kcal REAL CHECK (kcal IS NULL OR kcal >= 0),
  protein_g REAL CHECK (protein_g IS NULL OR protein_g >= 0),
  carbs_g REAL CHECK (carbs_g IS NULL OR carbs_g >= 0),
  fat_g REAL CHECK (fat_g IS NULL OR fat_g >= 0),
  fiber_g REAL CHECK (fiber_g IS NULL OR fiber_g >= 0),
  kcal_low REAL CHECK (kcal_low IS NULL OR kcal_low >= 0),
  kcal_high REAL CHECK (kcal_high IS NULL OR kcal_high >= 0),
  provenance TEXT NOT NULL CHECK (provenance = 'label'),
  source TEXT NOT NULL,
  PRIMARY KEY (user_id, intake_id),
  FOREIGN KEY (user_id, intake_id) REFERENCES intake_entries (user_id, id) ON DELETE CASCADE
) STRICT;
