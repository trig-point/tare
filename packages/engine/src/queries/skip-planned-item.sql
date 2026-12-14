UPDATE planned_items SET state = 'skipped', revision = revision + 1, updated_at = :updated_at
WHERE user_id = :user_id AND id = :id AND state = 'planned'
RETURNING id
