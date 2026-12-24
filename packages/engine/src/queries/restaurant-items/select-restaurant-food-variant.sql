SELECT item_id, variant FROM restaurant_variant_foods
WHERE user_id = :user_id AND food_id = :food_id LIMIT 1;
