INSERT INTO plan_settings (user_id, auto_order) VALUES (:user_id, :auto_order)
ON CONFLICT (user_id) DO UPDATE SET auto_order = excluded.auto_order
