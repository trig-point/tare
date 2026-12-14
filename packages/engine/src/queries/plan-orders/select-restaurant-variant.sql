SELECT variant.item_id FROM restaurant_item_variants variant
JOIN restaurant_items item ON item.user_id = variant.user_id AND item.id = variant.item_id
WHERE variant.user_id = :user_id AND variant.item_id = :item_id AND variant.variant = :variant
  AND variant.gone_at IS NULL AND item.gone_at IS NULL
