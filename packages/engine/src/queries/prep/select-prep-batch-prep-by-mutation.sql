SELECT batch_id, prep_day, spoil_by, released FROM prep_batch_preps
WHERE user_id = :user_id AND mutation_id = :mutation_id
