-- Null is the default orange.
ALTER TABLE users ADD COLUMN workout_color TEXT
  CHECK (workout_color GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]');
