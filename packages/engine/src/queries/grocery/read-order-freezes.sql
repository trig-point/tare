SELECT id AS freeze_id, order_revision, state, created_at
FROM grocery_freezes
WHERE order_id = :order_id AND user_id = :user_id
ORDER BY created_at DESC, id DESC LIMIT 60;
