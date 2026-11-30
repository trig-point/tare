SELECT id FROM grocery_batches WHERE user_id = :user_id AND id = :batch_id AND state = 'active';
