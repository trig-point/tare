SELECT preview.id, preview.order_id, preview.order_revision, preview.selected,
  preview.snapshot_hash, preview.plans, preview.waiting, preview.generation,
  preview.restore_nonce, preview.state, orders.issuer, orders.source_order_id
FROM grocery_order_previews AS preview
JOIN grocery_orders AS orders ON orders.id = preview.order_id
WHERE preview.id = :id AND orders.user_id = :user_id LIMIT 1;
