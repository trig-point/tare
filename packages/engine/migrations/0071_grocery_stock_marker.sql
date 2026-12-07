ALTER TABLE grocery_steps ADD COLUMN stock_marker TEXT;

UPDATE grocery_steps
SET stock_marker = 'tare-' || lower(hex(randomblob(4))) || '-' ||
    lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' ||
    lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(6)))
WHERE kind = 'stock_add' AND state = 'pending' AND stock_marker IS NULL;
