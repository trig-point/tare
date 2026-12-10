INSERT INTO restaurant_variant_foods (user_id, item_id, variant, food_id)
VALUES (:user_id, :item_id, :variant, :food_id)
RETURNING food_id;
