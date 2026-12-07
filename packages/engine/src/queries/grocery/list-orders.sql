SELECT issuer, source_order_id, placed_at, delivered_at
FROM grocery_orders
WHERE user_id = :user_id
ORDER BY coalesce(delivered_at, placed_at, created_at) DESC, id DESC;
