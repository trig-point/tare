INSERT INTO grocery_ignored_keys (user_id, mapping_key, generation, restore_nonce, created_at)
VALUES (:user_id, :mapping_key, :generation, :restore_nonce, :created_at)
ON CONFLICT (user_id, mapping_key) DO UPDATE SET
  generation = excluded.generation,
  restore_nonce = excluded.restore_nonce,
  created_at = excluded.created_at
WHERE generation <> excluded.generation OR restore_nonce <> excluded.restore_nonce;
