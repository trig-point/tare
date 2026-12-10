INSERT INTO restaurants (user_id, source, source_id, name)
VALUES (:user_id, :source, :source_id, :name)
ON CONFLICT (user_id, source, source_id) DO UPDATE SET name = excluded.name
RETURNING id;
