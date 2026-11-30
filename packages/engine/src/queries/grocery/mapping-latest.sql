SELECT * FROM grocery_mappings WHERE user_id = :user_id AND mapping_key = :mapping_key ORDER BY id DESC LIMIT 1;
