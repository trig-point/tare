INSERT INTO grocery_freezes (user_id, order_id, order_revision, preview_id, snapshot_hash, generation, restore_nonce, state, created_at)
VALUES (:user_id, :order_id, :order_revision, :preview_id, :snapshot_hash, :generation, :restore_nonce, 'frozen', :created_at)
RETURNING id;
