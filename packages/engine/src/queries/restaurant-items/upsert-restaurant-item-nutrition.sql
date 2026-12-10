INSERT INTO restaurant_item_variants (
  user_id, item_id, variant, kcal, kcal_low, kcal_high, protein_g, carbs_g, fat_g, fiber_g,
  provenance, source_note, nutrition_updated_at
)
VALUES (
  :user_id, :item_id, :variant, :kcal, :kcal_low, :kcal_high, :protein_g, :carbs_g, :fat_g, :fiber_g,
  :provenance, :source_note, :now
)
ON CONFLICT (item_id, variant) DO UPDATE SET
  kcal = excluded.kcal,
  kcal_low = excluded.kcal_low,
  kcal_high = excluded.kcal_high,
  protein_g = excluded.protein_g,
  carbs_g = excluded.carbs_g,
  fat_g = excluded.fat_g,
  fiber_g = excluded.fiber_g,
  provenance = excluded.provenance,
  source_note = excluded.source_note,
  nutrition_updated_at = excluded.nutrition_updated_at
WHERE (CASE excluded.provenance WHEN 'measured' THEN 3 WHEN 'published' THEN 2 ELSE 1 END)
  >= (CASE restaurant_item_variants.provenance WHEN 'measured' THEN 3 WHEN 'published' THEN 2 WHEN 'estimated' THEN 1 ELSE 0 END)
RETURNING item_id;
