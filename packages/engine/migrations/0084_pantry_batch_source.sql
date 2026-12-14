-- A request comes from an intake or from a prep batch input, never both. Added without a rebuild so the intake triggers stay.
ALTER TABLE pantry_requests ADD COLUMN prep_batch_id INTEGER REFERENCES prep_batches(id) CHECK (prep_batch_id IS NULL OR intake_id IS NULL);
CREATE INDEX pantry_requests_prep_batch ON pantry_requests (user_id, prep_batch_id) WHERE prep_batch_id IS NOT NULL;

-- A column reference cannot name the owner, so a trigger keeps a request on its own owner's batch.
CREATE TRIGGER pantry_requests_batch_owner_insert BEFORE INSERT ON pantry_requests WHEN NEW.prep_batch_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'prep batch owner mismatch') WHERE NOT EXISTS (
    SELECT 1 FROM prep_batches WHERE id = NEW.prep_batch_id AND user_id = NEW.user_id
  );
END;
CREATE TRIGGER pantry_requests_batch_owner_update BEFORE UPDATE OF prep_batch_id, user_id ON pantry_requests WHEN NEW.prep_batch_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'prep batch owner mismatch') WHERE NOT EXISTS (
    SELECT 1 FROM prep_batches WHERE id = NEW.prep_batch_id AND user_id = NEW.user_id
  );
END;

-- One row per stored batch input: the request it made, or the reason it made none.
-- Only a disabled pantry has no generation, and the rule is NULL-safe so a request row cannot skip it.
CREATE TABLE prep_input_outcomes (
  user_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 39),
  generation INTEGER CHECK (generation IS NULL OR generation > 0),
  request_id TEXT REFERENCES pantry_requests(id),
  reason TEXT CHECK (reason IN ('disabled', 'not_owner', 'reset_required', 'no_binding', 'product_missing', 'unit_mismatch', 'tare_enabled')),
  PRIMARY KEY (user_id, batch_id, position),
  FOREIGN KEY (user_id, batch_id, position) REFERENCES prep_batch_inputs(user_id, batch_id, position),
  CHECK ((request_id IS NULL) != (reason IS NULL)),
  CHECK ((generation IS NULL) = (reason IS 'disabled'))
) STRICT;
CREATE UNIQUE INDEX prep_input_outcomes_request ON prep_input_outcomes (request_id) WHERE request_id IS NOT NULL;
