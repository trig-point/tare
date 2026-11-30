INSERT INTO grocery_mappings (
  request_id, user_id, generation, restore_nonce, mapping_key, food_id,
  product_id, stock_unit_id, quantity_per_serving, details
) VALUES (
  :request_id, :user_id, :generation, :restore_nonce, :mapping_key, :food_id,
  :product_id, :stock_unit_id, :quantity_per_serving, :details
);
