UPDATE grocery_batch_leases SET expires_at = MAX(expires_at, :expires_at)
WHERE user_id = :user_id AND batch_id = :batch_id AND token = :token AND expires_at > :now
RETURNING token;
