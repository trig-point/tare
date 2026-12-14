SELECT outcome.batch_id, outcome.position, batch.recipe_name, input.food_name
FROM prep_input_outcomes outcome
JOIN prep_batches batch ON batch.user_id = outcome.user_id AND batch.id = outcome.batch_id
JOIN prep_batch_inputs input ON input.user_id = outcome.user_id AND input.batch_id = outcome.batch_id AND input.position = outcome.position
WHERE outcome.user_id = :user_id AND outcome.request_id = :request_id;
