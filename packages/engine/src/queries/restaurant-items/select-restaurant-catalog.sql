SELECT
  restaurant.id AS restaurant_id,
  restaurant.name AS restaurant_name,
  item.id AS item_id,
  item.name AS item_name,
  item.category,
  item.description,
  item.last_seen,
  variant.variant,
  variant.price_cents,
  (SELECT base.price_cents FROM restaurant_item_variants base
    WHERE base.item_id = item.id AND base.variant = '' AND base.gone_at IS NULL) AS base_price_cents,
  variant.kcal,
  variant.kcal_low,
  variant.kcal_high,
  variant.protein_g,
  variant.carbs_g,
  variant.fat_g,
  variant.provenance,
  variant.source_note
FROM restaurant_items item
JOIN restaurants restaurant ON restaurant.id = item.restaurant_id AND restaurant.user_id = item.user_id
LEFT JOIN restaurant_item_variants variant
  ON variant.item_id = item.id AND variant.user_id = item.user_id AND variant.gone_at IS NULL
WHERE item.user_id = :user_id AND item.gone_at IS NULL
ORDER BY restaurant.name, item.name, item.id, variant.variant;
