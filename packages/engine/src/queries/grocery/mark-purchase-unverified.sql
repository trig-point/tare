UPDATE grocery_steps SET reason = 'not_verified'
WHERE request_id = :request_id AND kind = 'stock_add' AND state = 'uncertain';
