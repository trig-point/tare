INSERT INTO restaurant_item_variants (user_id, item_id, variant)
SELECT user_id, id, '' FROM restaurant_items WHERE user_id = :user_id AND id = :item_id AND gone_at IS NULL
ON CONFLICT DO NOTHING
