DELETE FROM restaurant_variant_toppings
WHERE user_id = :user_id AND item_id = :item_id AND variant = :variant;
