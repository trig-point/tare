SELECT COUNT(*) AS count FROM planned_items
WHERE user_id = :user_id AND order_meal_id = :order_meal_id AND state = 'planned'
AND day >= :today AND template_id IS NOT NULL;
