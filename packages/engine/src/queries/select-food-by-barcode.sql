SELECT foods.id, foods.name, foods.serving_size, foods.serving_unit,
       foods.kcal, foods.protein_g
FROM food_barcodes
JOIN foods ON foods.user_id = food_barcodes.user_id AND foods.id = food_barcodes.food_id
WHERE food_barcodes.user_id = :user_id AND food_barcodes.barcode = :barcode
LIMIT 1;
