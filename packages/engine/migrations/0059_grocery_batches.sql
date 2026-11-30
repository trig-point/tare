CREATE TABLE grocery_batches (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  state TEXT NOT NULL CHECK (state IN ('active', 'closed')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  generation INTEGER NOT NULL CHECK (generation > 0),
  restore_nonce TEXT NOT NULL CHECK (length(restore_nonce) > 0),
  UNIQUE (user_id, id)
) STRICT;
CREATE UNIQUE INDEX grocery_batches_one_active ON grocery_batches (user_id) WHERE state = 'active';

CREATE TABLE grocery_batch_lines (
  batch_id INTEGER NOT NULL REFERENCES grocery_batches(id),
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 40),
  state TEXT NOT NULL CHECK (state IN ('draft', 'ready', 'executing', 'finished', 'cancelled')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  draft TEXT NOT NULL DEFAULT '{}' CHECK (json_type(draft) = 'object'),
  provenance TEXT NOT NULL DEFAULT '{}' CHECK (json_type(provenance) = 'object'),
  barcode_format TEXT CHECK (barcode_format IS NULL OR length(barcode_format) > 0),
  plan TEXT CHECK (plan IS NULL OR json_type(plan) = 'object'),
  restore_hold INTEGER NOT NULL DEFAULT 0 CHECK (restore_hold IN (0, 1)),
  PRIMARY KEY (batch_id, number),
  CHECK (state NOT IN ('executing', 'finished') OR plan IS NOT NULL)
) STRICT;

CREATE TABLE grocery_batch_request_ids (
  user_id INTEGER NOT NULL,
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) = 36 AND mutation_id = lower(mutation_id)),
  batch_id INTEGER NOT NULL,
  line_number INTEGER NOT NULL,
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
  PRIMARY KEY (user_id, mutation_id),
  FOREIGN KEY (user_id, batch_id) REFERENCES grocery_batches(user_id, id),
  FOREIGN KEY (batch_id, line_number) REFERENCES grocery_batch_lines(batch_id, number)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX grocery_batch_request_ids_current
  ON grocery_batch_request_ids (batch_id, line_number) WHERE retired = 0;

CREATE TABLE grocery_batch_leases (
  user_id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL,
  token TEXT NOT NULL CHECK (length(token) > 0),
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id, batch_id) REFERENCES grocery_batches(user_id, id)
) STRICT;

CREATE TRIGGER grocery_batch_request_ids_fresh BEFORE INSERT ON grocery_batch_request_ids
WHEN EXISTS (SELECT 1 FROM grocery_requests WHERE user_id = NEW.user_id AND mutation_id = NEW.mutation_id) BEGIN
  SELECT RAISE(ABORT, 'grocery request id already used');
END;
-- OR REPLACE deletes its conflicting row without the delete trigger and swaps NULL for the default,
-- so the table has no rowid and NULL is refused before conflict handling.
CREATE TRIGGER grocery_batch_request_ids_no_replace BEFORE INSERT ON grocery_batch_request_ids
WHEN NEW.retired IS NULL OR EXISTS (
  SELECT 1 FROM grocery_batch_request_ids
  WHERE (user_id = NEW.user_id AND mutation_id = NEW.mutation_id)
    OR (batch_id = NEW.batch_id AND line_number = NEW.line_number AND retired = 0 AND NEW.retired = 0)
) BEGIN
  SELECT RAISE(ABORT, 'grocery batch request id is kept');
END;
CREATE TRIGGER grocery_batch_request_ids_kept BEFORE DELETE ON grocery_batch_request_ids BEGIN
  SELECT RAISE(ABORT, 'grocery batch request ids are kept');
END;
CREATE TRIGGER grocery_batch_request_ids_immutable BEFORE UPDATE ON grocery_batch_request_ids
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.mutation_id IS NOT OLD.mutation_id
  OR NEW.batch_id IS NOT OLD.batch_id OR NEW.line_number IS NOT OLD.line_number
  OR NEW.retired IS NULL OR NEW.retired < OLD.retired BEGIN
  SELECT RAISE(ABORT, 'grocery batch request id is immutable');
END;
