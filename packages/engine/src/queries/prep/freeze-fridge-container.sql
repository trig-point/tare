UPDATE prep_containers SET state = 'frozen', planned_item_id = NULL, spoil_by = NULL, revision = revision + 1
WHERE user_id = :user_id AND id = :id AND state = 'fridge'
RETURNING id
