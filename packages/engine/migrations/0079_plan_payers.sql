-- tare:rebuild
-- Money is integer cents. Only labels are stored: no address, card number or vendor credential.
ALTER TABLE plan_settings ADD COLUMN overage_cap_cents INTEGER NOT NULL DEFAULT 0 CHECK (overage_cap_cents BETWEEN 0 AND 1000000);
ALTER TABLE plan_settings ADD COLUMN tip_percent REAL NOT NULL DEFAULT 0 CHECK (tip_percent BETWEEN 0 AND 100);
-- Changed only by its own browser-only operation, never through the settings save.
ALTER TABLE plan_settings ADD COLUMN auto_order INTEGER NOT NULL DEFAULT 0 CHECK (auto_order IN (0, 1));

-- A null daily amount is an uncapped payer. Bit n of weekday_mask is weekday n (0 = Sunday).
-- A payer that only past days use is archived, not deleted: past days keep its name, and
-- the name becomes free for a new payer.
CREATE TABLE plan_payers (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 40 AND name = trim(name)),
  daily_cents INTEGER CHECK (daily_cents IS NULL OR daily_cents BETWEEN 0 AND 1000000),
  weekday_mask INTEGER NOT NULL CHECK (weekday_mask BETWEEN 1 AND 127),
  delivery TEXT NOT NULL CHECK (delivery IN ('work', 'home')),
  groceries INTEGER NOT NULL CHECK (groceries IN (0, 1)),
  lunch INTEGER NOT NULL CHECK (lunch IN (0, 1)),
  archived_at TEXT CHECK (archived_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', archived_at, '+0 seconds') IS archived_at),
  CHECK (groceries + lunch >= 1),
  UNIQUE (user_id, id)
) STRICT;
CREATE UNIQUE INDEX plan_payers_active_name ON plan_payers (user_id, name) WHERE archived_at IS NULL;

-- Local clock minutes since midnight.
CREATE TABLE plan_payer_windows (
  user_id INTEGER NOT NULL,
  payer_id INTEGER NOT NULL,
  start_minute INTEGER NOT NULL CHECK (start_minute BETWEEN 0 AND 1438),
  end_minute INTEGER NOT NULL CHECK (end_minute BETWEEN 1 AND 1439),
  CHECK (start_minute < end_minute),
  PRIMARY KEY (payer_id, start_minute),
  FOREIGN KEY (user_id, payer_id) REFERENCES plan_payers (user_id, id) ON DELETE CASCADE
) STRICT;

-- A day holds lunch details only while its budget use is lunch or toss_up. Rows saved before this
-- migration may have that use without details; the operation requires them when the use is set.
CREATE TABLE plan_week_days_replacement (
  user_id INTEGER NOT NULL,
  week_id INTEGER NOT NULL,
  day TEXT NOT NULL CHECK (date(day, '+0 days') IS NOT NULL AND date(day, '+0 days') = day),
  free INTEGER NOT NULL DEFAULT 0 CHECK (free IN (0, 1)),
  budget_use TEXT NOT NULL DEFAULT 'none' CHECK (budget_use IN ('none', 'groceries', 'lunch', 'toss_up')),
  lunch_payer_id INTEGER,
  lunch_start_minute INTEGER CHECK (lunch_start_minute IS NULL OR lunch_start_minute BETWEEN 0 AND 1438),
  lunch_end_minute INTEGER CHECK (lunch_end_minute IS NULL OR lunch_end_minute BETWEEN 1 AND 1439),
  lunch_estimate_cents INTEGER CHECK (lunch_estimate_cents IS NULL OR lunch_estimate_cents BETWEEN 0 AND 1000000),
  CHECK ((lunch_payer_id IS NULL) = (lunch_start_minute IS NULL)
    AND (lunch_payer_id IS NULL) = (lunch_end_minute IS NULL)
    AND (lunch_payer_id IS NULL) = (lunch_estimate_cents IS NULL)),
  CHECK (lunch_start_minute IS NULL OR lunch_start_minute < lunch_end_minute),
  CHECK (lunch_payer_id IS NULL OR budget_use IN ('lunch', 'toss_up')),
  PRIMARY KEY (week_id, day),
  UNIQUE (user_id, day),
  FOREIGN KEY (user_id, week_id) REFERENCES plan_weeks (user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, lunch_payer_id) REFERENCES plan_payers (user_id, id)
) STRICT;

INSERT INTO plan_week_days_replacement (user_id, week_id, day, free, budget_use)
SELECT user_id, week_id, day, free, budget_use FROM plan_week_days;
DROP TABLE plan_week_days;
ALTER TABLE plan_week_days_replacement RENAME TO plan_week_days;
