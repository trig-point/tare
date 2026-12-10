SELECT item.id, item.name, restaurant.name AS restaurant_name
FROM restaurant_items item
JOIN restaurants restaurant ON restaurant.id = item.restaurant_id AND restaurant.user_id = item.user_id
WHERE item.user_id = :user_id AND item.id = :item_id LIMIT 1;
