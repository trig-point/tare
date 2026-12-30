SELECT id, batch_id, source, created_at, taken_back_at FROM prep_batch_purchases
WHERE user_id = :user_id AND taken_back_mutation_id = :mutation_id
