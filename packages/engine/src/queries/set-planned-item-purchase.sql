UPDATE planned_items SET purchase = :purchase, revision = revision + 1, updated_at = :updated_at
WHERE user_id = :user_id AND id = :id;
