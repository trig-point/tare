INSERT INTO grocery_order_previews (order_id, order_revision, selected, snapshot_hash,
  plans, waiting, generation, restore_nonce, state, created_at)
VALUES (:order_id, :order_revision, :selected, :snapshot_hash,
  :plans, :waiting, :generation, :restore_nonce, 'active', :created_at)
RETURNING id;
