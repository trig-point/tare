SELECT id, subtotal_cents, tip_cents, total_cents, restaurant_item_id, restaurant_variant, over_limit_reason, distance_miles, weather_extra_cents, approved_out_of_pocket_cents, cleared_at
FROM plan_order_carts WHERE user_id = :user_id AND id = :id
