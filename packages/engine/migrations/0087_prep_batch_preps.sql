-- One receipt per prepped batch, so a retried mutation id returns the stored result.
-- Released pairs are plain ids with no foreign key, so a later item change cannot block a replay.
CREATE TABLE prep_batch_preps (
  user_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) = 36 AND mutation_id = lower(mutation_id)),
  prep_day TEXT NOT NULL CHECK (date(prep_day, '+0 days') IS NOT NULL AND date(prep_day, '+0 days') = prep_day),
  spoil_by TEXT NOT NULL CHECK (date(spoil_by, '+0 days') IS NOT NULL AND date(spoil_by, '+0 days') = spoil_by),
  released TEXT NOT NULL CHECK (json_valid(released)),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  PRIMARY KEY (user_id, batch_id),
  UNIQUE (user_id, mutation_id),
  FOREIGN KEY (user_id, batch_id) REFERENCES prep_batches(user_id, id),
  CHECK (spoil_by >= prep_day)
) STRICT;
