UPDATE grocery_order_previews SET state = 'superseded'
WHERE order_id = :order_id AND state = 'active';
