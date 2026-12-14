-- The submit record stays on the week after it leaves `submitted`; the next submit overwrites it.
-- The last column carries the all-or-none rule so plan_weeks, the parent of days, intents and batches, is not rebuilt.
ALTER TABLE plan_weeks ADD COLUMN submitted_revision INTEGER CHECK (submitted_revision IS NULL OR submitted_revision >= 1);
ALTER TABLE plan_weeks ADD COLUMN submitted_protein_floor_g REAL CHECK (submitted_protein_floor_g IS NULL OR submitted_protein_floor_g > 0);
ALTER TABLE plan_weeks ADD COLUMN submitted_kcal_ceiling REAL CHECK (submitted_kcal_ceiling IS NULL OR submitted_kcal_ceiling > 0);
ALTER TABLE plan_weeks ADD COLUMN submitted_at TEXT CHECK (
  (submitted_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', submitted_at, '+0 seconds') IS submitted_at)
  AND (submitted_revision IS NULL) = (submitted_protein_floor_g IS NULL)
  AND (submitted_revision IS NULL) = (submitted_kcal_ceiling IS NULL)
  AND (submitted_revision IS NULL) = (submitted_at IS NULL)
);

-- One approval per week. The row is the receipt a retry reads back, so nothing cascades.
CREATE TABLE plan_week_approvals (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  week_id INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  protein_floor_g REAL NOT NULL CHECK (protein_floor_g > 0),
  kcal_ceiling REAL NOT NULL CHECK (kcal_ceiling > 0),
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) = 36 AND mutation_id = lower(mutation_id)),
  approved_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', approved_at, '+0 seconds') IS approved_at),
  UNIQUE (user_id, id),
  UNIQUE (user_id, week_id),
  UNIQUE (user_id, mutation_id),
  FOREIGN KEY (user_id, week_id) REFERENCES plan_weeks (user_id, id)
) STRICT;

CREATE TABLE plan_week_approval_intents (
  user_id INTEGER NOT NULL,
  approval_id INTEGER NOT NULL,
  intent_id INTEGER NOT NULL,
  PRIMARY KEY (approval_id, intent_id),
  FOREIGN KEY (user_id, approval_id) REFERENCES plan_week_approvals (user_id, id),
  FOREIGN KEY (user_id, intent_id) REFERENCES plan_order_intents (user_id, id)
) STRICT;
