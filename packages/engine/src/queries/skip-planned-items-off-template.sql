UPDATE planned_items SET state = 'skipped', revision = revision + 1, updated_at = :updated_at
WHERE user_id = :user_id AND day = :day AND state = 'planned'
AND template_id IS NOT NULL AND template_id != :template_id
RETURNING id, state;
