SELECT EXISTS (SELECT 1 FROM restaurant_items WHERE user_id = :user_id) AS present;
