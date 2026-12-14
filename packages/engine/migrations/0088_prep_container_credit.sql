-- The client id of the intake entry that marked this container eaten. Only the container sweep
-- writes it, so a meal-action eat leaves it null; null means no reservation. It carries the
-- credit across sweeps so later time edits and backfills cannot credit a second container.
ALTER TABLE prep_containers ADD COLUMN eaten_entry_client_id TEXT;
