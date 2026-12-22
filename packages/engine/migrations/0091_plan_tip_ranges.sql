-- The tip is a dollar amount per distance range. No rows means the defaults in plan/tip-ranges.ts,
-- so nothing is seeded. A null limit is the last range, which covers every farther delivery.
CREATE TABLE plan_tip_ranges (
  user_id INTEGER NOT NULL REFERENCES users (id),
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 6),
  up_to_miles REAL CHECK (up_to_miles > 0 AND up_to_miles <= 100),
  tip_cents INTEGER NOT NULL CHECK (tip_cents BETWEEN 0 AND 1000000),
  PRIMARY KEY (user_id, position)
) STRICT;
CREATE UNIQUE INDEX plan_tip_ranges_farther ON plan_tip_ranges (user_id) WHERE up_to_miles IS NULL;

ALTER TABLE plan_order_carts ADD COLUMN distance_miles REAL CHECK (distance_miles BETWEEN 0 AND 100);
ALTER TABLE plan_settings DROP COLUMN tip_percent;
ALTER TABLE plan_order_claims DROP COLUMN tip_percent;
