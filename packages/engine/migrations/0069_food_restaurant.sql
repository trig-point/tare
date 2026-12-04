ALTER TABLE foods ADD COLUMN restaurant TEXT
  CHECK (restaurant IS NULL OR (restaurant = trim(restaurant) AND restaurant <> ''));
