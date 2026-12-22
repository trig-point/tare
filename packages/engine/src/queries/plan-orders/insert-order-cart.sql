INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, restaurant_item_id, restaurant_variant, over_limit_reason, distance_miles, created_at)
VALUES (:user_id, :intent_id, :subtotal_cents, :tip_cents, :total_cents, :restaurant_item_id, :restaurant_variant, :over_limit_reason, :distance_miles, :created_at)
RETURNING id
