SELECT food_id FROM restaurant_variant_foods
WHERE user_id = :user_id AND item_id = :item_id AND variant = :variant LIMIT 1;
