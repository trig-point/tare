ALTER TABLE planned_items ADD COLUMN purchase TEXT
  CHECK (purchase IS NULL OR (food_id IS NOT NULL AND purchase IN ('to_buy', 'bought')));
