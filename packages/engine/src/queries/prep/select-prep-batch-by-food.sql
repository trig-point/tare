SELECT id, prep_day FROM prep_batches WHERE user_id = :user_id AND food_id = :food_id LIMIT 1
