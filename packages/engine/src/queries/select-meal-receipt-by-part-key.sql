SELECT created_at, part_count, client_id FROM meal_receipts WHERE user_id = :user_id AND part_key = :part_key LIMIT 1;
