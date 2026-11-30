UPDATE grocery_batches SET state = :state, revision = revision + 1
WHERE user_id = :user_id AND id = :batch_id;
