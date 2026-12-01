ALTER TABLE grocery_batch_lines ADD COLUMN confirmed_plan TEXT CHECK (confirmed_plan IS NULL OR json_type(confirmed_plan) = 'object');
ALTER TABLE grocery_batch_lines ADD COLUMN predecessors TEXT NOT NULL DEFAULT '[]' CHECK (json_type(predecessors) = 'array');
ALTER TABLE grocery_batch_lines ADD COLUMN substitutions TEXT CHECK (substitutions IS NULL OR json_type(substitutions) = 'array');
