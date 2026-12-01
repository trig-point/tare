SELECT id, snapshot_hash FROM grocery_order_previews
WHERE order_id = :order_id AND order_revision = :order_revision AND state = 'active' LIMIT 1;
