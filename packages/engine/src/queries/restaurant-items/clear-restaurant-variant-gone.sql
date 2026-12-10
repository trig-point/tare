UPDATE restaurant_item_variants SET gone_at = NULL
WHERE user_id = :user_id AND item_id = :item_id AND variant = :variant AND gone_at IS NOT NULL;
