SELECT
  r.name AS restaurant_name,
  i.id AS item_id,
  i.name AS item_name,
  v.variant,
  v.price_cents,
  (SELECT base.price_cents FROM restaurant_item_variants base
    WHERE base.item_id = i.id AND base.variant = '' AND base.gone_at IS NULL) AS base_price_cents,
  v.kcal,
  v.protein_g,
  v.provenance,
  v.source_note,
  r.id AS restaurant_id
FROM restaurant_items i
JOIN restaurants r ON r.id = i.restaurant_id AND r.user_id = i.user_id
LEFT JOIN restaurant_item_variants v
  ON v.item_id = i.id AND v.user_id = i.user_id AND v.gone_at IS NULL
WHERE i.user_id = :user_id AND i.gone_at IS NULL
  AND (:place IS NULL OR EXISTS (
    SELECT 1 FROM restaurant_distances near
    WHERE near.restaurant_id = r.id AND near.user_id = :user_id AND near.place = :place
      AND (:max_miles IS NULL OR near.miles <= :max_miles)))
  AND (:min_protein_g IS NULL OR v.protein_g >= :min_protein_g)
  AND (:max_kcal IS NULL OR v.kcal <= :max_kcal)
  -- One LIKE over the joined fields, split by an unprintable separator so a match cannot span two fields.
  AND (:pattern IS NULL OR (
    r.name || char(31) || i.name || char(31) || COALESCE(i.category, '') || char(31) || COALESCE(i.description, '')
  ) LIKE :pattern ESCAPE '!');
