-- tare:rebuild
-- A container fills at most one planned item. Frozen and discarded containers hold no link; an
-- eaten one keeps it as history. spoil_by is set once a container is in the fridge.
CREATE TABLE prep_containers_replacement (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 12),
  state TEXT NOT NULL DEFAULT 'planned_prep' CHECK (state IN ('planned_prep', 'fridge', 'frozen', 'eaten', 'discarded')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  planned_item_id INTEGER,
  spoil_by TEXT CHECK (spoil_by IS NULL OR (date(spoil_by, '+0 days') IS NOT NULL AND date(spoil_by, '+0 days') = spoil_by)),
  UNIQUE (user_id, id),
  UNIQUE (batch_id, number),
  FOREIGN KEY (user_id, batch_id) REFERENCES prep_batches(user_id, id),
  FOREIGN KEY (user_id, planned_item_id) REFERENCES planned_items(user_id, id),
  CHECK (
    (state IN ('fridge', 'eaten') AND spoil_by IS NOT NULL)
    OR (state IN ('planned_prep', 'frozen') AND spoil_by IS NULL)
    OR state = 'discarded'
  ),
  CHECK (planned_item_id IS NULL OR state NOT IN ('frozen', 'discarded'))
) STRICT;
INSERT INTO prep_containers_replacement (id, user_id, batch_id, number, state, revision)
SELECT id, user_id, batch_id, number, state, revision FROM prep_containers;
DROP TABLE prep_containers;
ALTER TABLE prep_containers_replacement RENAME TO prep_containers;
CREATE UNIQUE INDEX prep_containers_planned_item ON prep_containers (user_id, planned_item_id) WHERE planned_item_id IS NOT NULL;

-- Items placed before containers could link: a batch food needs a container, which they lack.
UPDATE planned_items SET state = 'skipped', revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE state = 'planned' AND food_id IN (SELECT food_id FROM prep_batches);
