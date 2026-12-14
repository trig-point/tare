-- Money is integer cents. An intent stores its payer and window; the delivery label and the
-- display cap are read from the payer and settings. Window minutes are local clock minutes.
-- A payer or week day that an intent uses cannot be deleted.
CREATE TABLE plan_order_intents (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  week_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('groceries', 'lunch')),
  payer_id INTEGER NOT NULL,
  start_minute INTEGER NOT NULL CHECK (start_minute BETWEEN 0 AND 1438),
  end_minute INTEGER NOT NULL CHECK (end_minute BETWEEN 1 AND 1439),
  estimate_cents INTEGER NOT NULL CHECK (estimate_cents BETWEEN 0 AND 1000000),
  state TEXT NOT NULL CHECK (state IN ('unapproved', 'approved', 'awaiting_confirm', 'claimable', 'placing', 'placed', 'failed', 'uncertain', 'cancelled')),
  changed_after_approval INTEGER NOT NULL DEFAULT 0 CHECK (changed_after_approval IN (0, 1)),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  cancelled_at TEXT CHECK (cancelled_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', cancelled_at, '+0 seconds') IS cancelled_at),
  CHECK (start_minute < end_minute),
  CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL)),
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id, week_id) REFERENCES plan_weeks (user_id, id),
  FOREIGN KEY (week_id, day) REFERENCES plan_week_days (week_id, day),
  FOREIGN KEY (user_id, payer_id) REFERENCES plan_payers (user_id, id)
) STRICT;
CREATE INDEX plan_order_intents_week ON plan_order_intents (user_id, week_id);
CREATE INDEX plan_order_intents_payer_day ON plan_order_intents (user_id, payer_id, day);
CREATE UNIQUE INDEX plan_order_intents_live_lunch ON plan_order_intents (user_id, day)
  WHERE purpose = 'lunch' AND state NOT IN ('placed', 'failed', 'cancelled');

-- Positions count from 1. Keep days apply to fresh lines only.
CREATE TABLE plan_order_lines (
  user_id INTEGER NOT NULL,
  intent_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 60),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  quantity TEXT NOT NULL CHECK (length(quantity) BETWEEN 1 AND 40),
  estimate_cents INTEGER NOT NULL CHECK (estimate_cents BETWEEN 0 AND 1000000),
  freshness TEXT NOT NULL CHECK (freshness IN ('staple', 'frozen', 'fresh')),
  keep_days INTEGER CHECK (keep_days IS NULL OR keep_days BETWEEN 1 AND 60),
  freeze_on_arrival INTEGER NOT NULL DEFAULT 0 CHECK (freeze_on_arrival IN (0, 1)),
  CHECK ((freshness = 'fresh') = (keep_days IS NOT NULL)),
  CHECK (freshness = 'fresh' OR freeze_on_arrival = 0),
  PRIMARY KEY (intent_id, position),
  FOREIGN KEY (user_id, intent_id) REFERENCES plan_order_intents (user_id, id) ON DELETE CASCADE
) STRICT;
