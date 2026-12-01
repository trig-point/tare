INSERT INTO grocery_staged_setups (line_id, input, input_hash, order_revision_seen, generation, restore_nonce, created_at)
VALUES (:line_id, :input, :input_hash, :order_revision_seen, :generation, :restore_nonce, :created_at)
ON CONFLICT (line_id) DO UPDATE SET input = excluded.input, input_hash = excluded.input_hash,
  order_revision_seen = excluded.order_revision_seen, generation = excluded.generation,
  restore_nonce = excluded.restore_nonce, created_at = excluded.created_at;
