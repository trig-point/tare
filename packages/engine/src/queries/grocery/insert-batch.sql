INSERT INTO grocery_batches (user_id, state, generation, restore_nonce)
VALUES (:user_id, 'active', :generation, :restore_nonce)
RETURNING *;
