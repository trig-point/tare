UPDATE grocery_order_lines
SET state = 'frozen', revision = revision + 1, updated_at = :now
WHERE id = :id AND state = 'open' AND revision = :revision RETURNING revision;
