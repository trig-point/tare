INSERT INTO restaurant_variant_toppings (
  user_id, item_id, variant, name, serving, kcal, protein_g, carbs_g, fat_g,
  provenance, source_note, on_by_default
)
VALUES (
  :user_id, :item_id, :variant, :name, :serving, :kcal, :protein_g, :carbs_g, :fat_g,
  :provenance, :source_note, :on_by_default
);
