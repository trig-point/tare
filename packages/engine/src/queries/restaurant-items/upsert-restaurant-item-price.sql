INSERT INTO restaurant_item_variants (user_id, item_id, variant, price_cents)
VALUES (:user_id, :item_id, :variant, :price_cents)
ON CONFLICT (item_id, variant) DO UPDATE SET price_cents = excluded.price_cents;
