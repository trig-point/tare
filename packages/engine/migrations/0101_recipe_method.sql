ALTER TABLE recipes ADD COLUMN source_url TEXT CHECK (source_url IS NULL OR (source_url LIKE 'https://%' AND length(source_url) <= 500));
ALTER TABLE recipes ADD COLUMN source_name TEXT CHECK (source_name IS NULL OR length(source_name) BETWEEN 1 AND 120);
ALTER TABLE recipes ADD COLUMN source_changes TEXT CHECK (source_changes IS NULL OR length(source_changes) BETWEEN 1 AND 500);
-- A JSON array of step texts, in cooking order.
ALTER TABLE recipes ADD COLUMN steps TEXT CHECK (steps IS NULL OR (json_type(steps) = 'array' AND json_array_length(steps) BETWEEN 1 AND 30));
