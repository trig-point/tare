INSERT INTO prep_batch_purchases (user_id, batch_id, mutation_id, source, order_intent_id, created_at)
VALUES (:user_id, :batch_id, :mutation_id, :source, :order_intent_id, :created_at)
RETURNING id, batch_id, source, created_at, taken_back_at
