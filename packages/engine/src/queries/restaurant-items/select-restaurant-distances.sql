SELECT restaurant_id, miles FROM restaurant_distances
WHERE user_id = :user_id AND place = :place;
