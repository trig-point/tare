SELECT id, revision, placed_at, delivered_at, payload_hash FROM grocery_orders
WHERE user_id = :user_id AND issuer = :issuer AND source_order_id = :source_order_id LIMIT 1;
