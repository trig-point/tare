SELECT batch.id, batch.recipe_id, batch.recipe_name, batch.slot, batch.prep_day, batch.scale, batch.containers, batch.food_id,
  food.kcal, food.protein_g, food.carbs_g, food.fat_g, food.fiber_g,
  CASE WHEN prep.batch_id IS NOT NULL THEN 'cooked'
       WHEN purchase.id IS NOT NULL THEN 'bought'
       ELSE 'planned' END AS step,
  purchase.id AS purchase_id, purchase.source AS purchase_source, purchase.created_at AS purchase_at
FROM prep_batches batch
JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
JOIN foods food ON food.user_id = batch.user_id AND food.id = batch.food_id
LEFT JOIN prep_batch_preps prep ON prep.user_id = batch.user_id AND prep.batch_id = batch.id
LEFT JOIN prep_batch_purchases purchase ON purchase.user_id = batch.user_id AND purchase.batch_id = batch.id AND purchase.taken_back_at IS NULL
WHERE batch.user_id = :user_id AND week.start_day = :week_start
ORDER BY batch.id
