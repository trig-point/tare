ALTER TABLE grocery_line_attachments ADD COLUMN unit_id INTEGER CHECK (unit_id IS NULL OR unit_id > 0);
ALTER TABLE grocery_line_attachments ADD COLUMN location_id INTEGER CHECK (location_id IS NULL OR location_id > 0);
ALTER TABLE grocery_line_attachments ADD COLUMN product_id INTEGER CHECK (product_id IS NULL OR product_id > 0);
ALTER TABLE grocery_line_attachments ADD COLUMN food_id INTEGER CHECK (food_id IS NULL OR food_id > 0);
