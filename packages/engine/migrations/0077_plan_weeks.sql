-- A null limit means unset: it reads as today's target. Weekdays count from 0 = Sunday.
CREATE TABLE plan_settings (
  user_id INTEGER PRIMARY KEY NOT NULL REFERENCES users(id),
  protein_floor_g REAL CHECK (protein_floor_g IS NULL OR protein_floor_g > 0),
  kcal_ceiling REAL CHECK (kcal_ceiling IS NULL OR kcal_ceiling > 0),
  prep_weekday INTEGER NOT NULL DEFAULT 0 CHECK (prep_weekday BETWEEN 0 AND 6),
  pending_prep_weekday INTEGER CHECK (pending_prep_weekday IS NULL OR (pending_prep_weekday BETWEEN 0 AND 6 AND pending_prep_weekday <> prep_weekday)),
  keep_days INTEGER NOT NULL DEFAULT 4 CHECK (keep_days BETWEEN 1 AND 7),
  free_days_per_week INTEGER NOT NULL DEFAULT 1 CHECK (free_days_per_week BETWEEN 0 AND 7),
  graduation_count INTEGER NOT NULL DEFAULT 5 CHECK (graduation_count BETWEEN 1 AND 20)
) STRICT;

CREATE TABLE plan_weeks (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  start_day TEXT NOT NULL CHECK (date(start_day, '+0 days') IS NOT NULL AND date(start_day, '+0 days') = start_day),
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'submitted', 'approved', 'changes_requested')),
  change_note TEXT CHECK (change_note IS NULL OR length(change_note) <= 2000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  UNIQUE (user_id, id),
  UNIQUE (user_id, start_day)
) STRICT;

-- The unique day per person keeps a day out of two weeks. A day's type stays in day_type_choices.
CREATE TABLE plan_week_days (
  user_id INTEGER NOT NULL,
  week_id INTEGER NOT NULL,
  day TEXT NOT NULL CHECK (date(day, '+0 days') IS NOT NULL AND date(day, '+0 days') = day),
  free INTEGER NOT NULL DEFAULT 0 CHECK (free IN (0, 1)),
  budget_use TEXT NOT NULL DEFAULT 'none' CHECK (budget_use IN ('none', 'groceries', 'lunch', 'toss_up')),
  PRIMARY KEY (week_id, day),
  UNIQUE (user_id, day),
  FOREIGN KEY (user_id, week_id) REFERENCES plan_weeks(user_id, id) ON DELETE CASCADE
) STRICT;
