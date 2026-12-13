SELECT position, food_id, source_food_id, grams, servings, note, food_name, amount_text
FROM prep_batch_inputs WHERE user_id = :user_id AND batch_id = :batch_id ORDER BY position
