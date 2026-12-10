INSERT INTO restaurant_distances (user_id, restaurant_id, place, miles)
VALUES (:user_id, :restaurant_id, :place, :miles)
ON CONFLICT (restaurant_id, place) DO UPDATE SET miles = excluded.miles;
