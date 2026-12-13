SELECT batch.id, batch.recipe_id, batch.recipe_revision, batch.recipe_name, batch.slot, batch.scale, batch.containers,
  batch.food_id, batch.prep_day, batch.week_revision, batch.request_hash, week.start_day AS week_start
FROM prep_batches batch JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
WHERE batch.user_id = :user_id AND batch.mutation_id = :mutation_id
