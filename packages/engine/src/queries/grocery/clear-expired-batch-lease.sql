DELETE FROM grocery_batch_leases WHERE user_id = :user_id AND expires_at <= :now;
