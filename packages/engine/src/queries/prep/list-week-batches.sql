SELECT batch.id, batch.recipe_id, batch.recipe_name, batch.slot, batch.prep_day, batch.scale, batch.containers, batch.food_id,
  food.kcal, food.protein_g, food.carbs_g, food.fat_g, food.fiber_g
FROM prep_batches batch
JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
JOIN foods food ON food.user_id = batch.user_id AND food.id = batch.food_id
WHERE batch.user_id = :user_id AND week.start_day = :week_start
ORDER BY batch.id
