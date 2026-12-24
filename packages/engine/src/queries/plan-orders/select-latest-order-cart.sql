SELECT id, intent_id, subtotal_cents, tip_cents, total_cents, restaurant_item_id, restaurant_variant, over_limit_reason, distance_miles, weather_extra_cents, approved_out_of_pocket_cents, created_at, cleared_at
FROM plan_order_carts WHERE user_id = :user_id AND intent_id = :intent_id ORDER BY id DESC LIMIT 1
