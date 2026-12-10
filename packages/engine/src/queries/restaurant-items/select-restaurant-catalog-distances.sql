SELECT restaurant_id, place, miles FROM restaurant_distances
WHERE user_id = :user_id
ORDER BY place, restaurant_id;
