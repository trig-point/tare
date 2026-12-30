SELECT id, batch_id, source, order_intent_id, created_at, taken_back_at FROM prep_batch_purchases
WHERE user_id = :user_id AND mutation_id = :mutation_id
