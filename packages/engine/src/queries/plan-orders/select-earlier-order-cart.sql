SELECT id, restaurant_item_id, restaurant_variant
FROM plan_order_carts
WHERE user_id = :user_id AND intent_id = :intent_id AND id < :id
ORDER BY id DESC LIMIT 1
