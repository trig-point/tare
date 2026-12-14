SELECT id, batch_id, number, state, revision, spoil_by, planned_item_id
FROM prep_containers
WHERE user_id = :user_id AND id = :id
