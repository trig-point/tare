UPDATE grocery_order_previews SET state = 'consumed'
WHERE id = :id AND state = 'active' RETURNING id;
