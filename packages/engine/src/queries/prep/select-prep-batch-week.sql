SELECT batch.id, batch.prep_day, week.start_day AS week_start
FROM prep_batches batch JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
WHERE batch.user_id = :user_id AND batch.id = :id
