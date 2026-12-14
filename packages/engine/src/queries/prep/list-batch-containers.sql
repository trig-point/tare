SELECT id, number, state, revision, spoil_by, planned_item_id
FROM prep_containers
WHERE user_id = :user_id AND batch_id = :batch_id
ORDER BY number
