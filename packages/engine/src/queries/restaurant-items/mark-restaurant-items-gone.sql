UPDATE restaurant_items SET gone_at = :now
WHERE user_id = :user_id AND restaurant_id = :restaurant_id AND gone_at IS NULL
  AND source_id NOT IN (SELECT value FROM json_each(:present_source_ids))
RETURNING id;
