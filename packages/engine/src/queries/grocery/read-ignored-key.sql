SELECT generation, restore_nonce FROM grocery_ignored_keys
WHERE user_id = :user_id AND mapping_key = :mapping_key;
