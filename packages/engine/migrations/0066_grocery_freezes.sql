CREATE TABLE grocery_freezes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER NOT NULL REFERENCES grocery_orders(id),
  order_revision INTEGER NOT NULL CHECK (order_revision > 0),
  preview_id INTEGER NOT NULL UNIQUE REFERENCES grocery_order_previews(id),
  snapshot_hash TEXT NOT NULL,
  generation INTEGER NOT NULL,
  restore_nonce TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('frozen', 'released', 'finished')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE grocery_freeze_plans (
  freeze_id INTEGER NOT NULL REFERENCES grocery_freezes(id),
  number INTEGER NOT NULL CHECK (number > 0),
  plan_hash TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (json_valid(plan)),
  runner_id TEXT NOT NULL UNIQUE CHECK (
    length(runner_id) = 36 AND runner_id = lower(runner_id)
    AND runner_id GLOB 'r???????-????-????-????-????????????'
  ),
  PRIMARY KEY (freeze_id, number)
) STRICT;

CREATE TRIGGER grocery_freeze_plans_kept BEFORE DELETE ON grocery_freeze_plans BEGIN
  SELECT RAISE(ABORT, 'grocery freeze plans are kept');
END;
CREATE TRIGGER grocery_freeze_plans_immutable BEFORE UPDATE ON grocery_freeze_plans BEGIN
  SELECT RAISE(ABORT, 'grocery freeze plans are immutable');
END;
CREATE TRIGGER grocery_freeze_plans_no_replace BEFORE INSERT ON grocery_freeze_plans
WHEN EXISTS (SELECT 1 FROM grocery_freeze_plans
  WHERE runner_id = NEW.runner_id OR (freeze_id = NEW.freeze_id AND number = NEW.number)) BEGIN
  SELECT RAISE(ABORT, 'grocery freeze plans are kept');
END;

CREATE TABLE grocery_freeze_lines (
  freeze_id INTEGER NOT NULL REFERENCES grocery_freezes(id),
  plan_number INTEGER NOT NULL,
  line_id INTEGER NOT NULL REFERENCES grocery_order_lines(id),
  line_revision INTEGER NOT NULL CHECK (line_revision > 0),
  PRIMARY KEY (freeze_id, line_id),
  FOREIGN KEY (freeze_id, plan_number) REFERENCES grocery_freeze_plans(freeze_id, number)
) STRICT;
