UPDATE prep_batch_purchases
SET taken_back_at = :taken_back_at, taken_back_mutation_id = :mutation_id
WHERE user_id = :user_id AND id = :id AND taken_back_at IS NULL
RETURNING id, batch_id, source, created_at, taken_back_at
