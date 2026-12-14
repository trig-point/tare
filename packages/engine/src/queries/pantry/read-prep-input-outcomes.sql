SELECT position, generation, request_id, reason FROM prep_input_outcomes
WHERE user_id = :user_id AND batch_id = :batch_id ORDER BY position;
