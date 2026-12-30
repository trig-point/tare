SELECT id FROM prep_batch_purchases
WHERE user_id = :user_id AND batch_id = :batch_id AND taken_back_at IS NOT NULL
LIMIT 1
