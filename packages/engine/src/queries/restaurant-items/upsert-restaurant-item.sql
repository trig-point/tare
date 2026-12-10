INSERT INTO restaurant_items (user_id, restaurant_id, source_id, name, description, category, first_seen, last_seen)
VALUES (:user_id, :restaurant_id, :source_id, :name, :description, :category, :now, :now)
ON CONFLICT (restaurant_id, source_id) DO UPDATE SET
  name = excluded.name,
  description = COALESCE(:description, restaurant_items.description),
  category = COALESCE(:category, restaurant_items.category),
  last_seen = excluded.last_seen,
  gone_at = NULL
RETURNING id;
