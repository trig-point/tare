CREATE TABLE prep_batch_purchases (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) = 36 AND mutation_id = lower(mutation_id)),
  source TEXT NOT NULL CHECK (source IN ('person', 'plan_order')),
  order_intent_id INTEGER,
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  taken_back_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', taken_back_at, '+0 seconds') IS taken_back_at),
  taken_back_mutation_id TEXT CHECK (length(taken_back_mutation_id) = 36 AND taken_back_mutation_id = lower(taken_back_mutation_id)),
  UNIQUE (user_id, mutation_id),
  FOREIGN KEY (user_id, batch_id) REFERENCES prep_batches (user_id, id),
  FOREIGN KEY (user_id, order_intent_id) REFERENCES plan_order_intents (user_id, id),
  CHECK ((source = 'plan_order') = (order_intent_id IS NOT NULL)),
  CHECK ((taken_back_at IS NULL) = (taken_back_mutation_id IS NULL))
) STRICT;

CREATE UNIQUE INDEX prep_batch_purchases_active ON prep_batch_purchases (user_id, batch_id) WHERE taken_back_at IS NULL;
CREATE UNIQUE INDEX prep_batch_purchases_take_back ON prep_batch_purchases (user_id, taken_back_mutation_id) WHERE taken_back_mutation_id IS NOT NULL;
