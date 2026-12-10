SELECT
  restaurant.name AS restaurant_name,
  item.id AS item_id,
  item.name AS item_name,
  variant.variant,
  variant.price_cents,
  (SELECT base.price_cents FROM restaurant_item_variants base
    WHERE base.item_id = item.id AND base.variant = '' AND base.gone_at IS NULL) AS base_price_cents,
  variant.kcal,
  variant.protein_g,
  variant.provenance,
  variant.source_note,
  restaurant.id AS restaurant_id
FROM restaurant_items item
JOIN restaurants restaurant ON restaurant.id = item.restaurant_id AND restaurant.user_id = item.user_id
LEFT JOIN restaurant_item_variants variant
  ON variant.item_id = item.id AND variant.user_id = item.user_id AND variant.gone_at IS NULL
WHERE item.user_id = :user_id AND item.gone_at IS NULL
  AND (:place IS NULL OR EXISTS (
    SELECT 1 FROM restaurant_distances near
    WHERE near.restaurant_id = restaurant.id AND near.user_id = :user_id AND near.place = :place
      AND (:max_miles IS NULL OR near.miles <= :max_miles)))
  AND (:min_protein_g IS NULL OR variant.protein_g >= :min_protein_g)
  AND (:max_kcal IS NULL OR variant.kcal <= :max_kcal)
  -- One LIKE over the joined fields, split by an unprintable separator so a match cannot span two fields.
  AND (:pattern IS NULL OR (
    restaurant.name || char(31) || item.name || char(31) || COALESCE(item.category, '') || char(31) || COALESCE(item.description, '')
  ) LIKE :pattern ESCAPE '!');
