INSERT INTO grocery_line_attachments (line_id, setup_id, setup_hash, line_revision_seen,
  stock_per_unit_micros, shelf_life_days, generation, restore_nonce, created_at)
VALUES (:line_id, :setup_id, :setup_hash, :line_revision_seen,
  :stock_per_unit_micros, :shelf_life_days, :generation, :restore_nonce, :created_at);
