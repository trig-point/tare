ALTER TABLE days ADD COLUMN holiday_kcal REAL CHECK (holiday_kcal > 0);
-- The entry is found by its client id: a row id can be reused after a delete.
ALTER TABLE days ADD COLUMN holiday_client_id TEXT;
ALTER TABLE days ADD COLUMN holiday_added_kcal REAL;
