DELETE FROM grocery_batch_leases
WHERE user_id = :user_id AND batch_id = :batch_id AND token = :token
RETURNING token;
