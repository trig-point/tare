INSERT INTO grocery_orders
  (user_id, issuer, source_order_id, placed_at, delivered_at, payload_hash, created_at, updated_at)
VALUES (:user_id, :issuer, :source_order_id, :placed_at, :delivered_at, :payload_hash, :now, :now)
RETURNING id, revision;
