INSERT INTO grocery_batch_leases (user_id, batch_id, token, expires_at)
VALUES (:user_id, :batch_id, :token, :expires_at)
ON CONFLICT(user_id) DO NOTHING
RETURNING token;
