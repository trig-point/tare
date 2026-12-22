SELECT id FROM foods
WHERE user_id = :user_id AND id = :id AND NOT EXISTS (
  SELECT 1 FROM regular_meals
  WHERE regular_meals.user_id = :user_id AND regular_meals.food_id = :id
    AND regular_meals.archived_at IS NOT NULL
)
LIMIT 1;
