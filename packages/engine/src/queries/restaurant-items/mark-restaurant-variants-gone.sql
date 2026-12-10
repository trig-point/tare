UPDATE restaurant_item_variants SET gone_at = :now
WHERE user_id = :user_id AND item_id = :item_id AND variant <> '' AND gone_at IS NULL
  AND variant NOT IN (SELECT value FROM json_each(:present_variants))
RETURNING item_id;
