SELECT container.id, container.batch_id, container.number, container.state, container.revision, container.planned_item_id
FROM prep_containers container
JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
WHERE container.user_id = :user_id AND week.start_day = :week_start
ORDER BY container.batch_id, container.number
