UPDATE grocery_requests SET state = 'abandoned', updated_at = :now
WHERE id = :id AND state = 'open' AND restore_nonce = :nonce
AND NOT EXISTS (SELECT 1 FROM grocery_steps WHERE request_id = :id AND state IN ('sending', 'uncertain'))
AND EXISTS (SELECT 1 FROM grocery_steps WHERE request_id = :id AND kind = 'stock_add' AND state = 'pending' AND stock_log_max IS NULL)
RETURNING id;
