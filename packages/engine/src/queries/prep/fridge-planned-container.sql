UPDATE prep_containers SET state = 'fridge', spoil_by = :spoil_by, planned_item_id = :planned_item_id, revision = revision + 1
WHERE user_id = :user_id AND id = :id AND state = 'planned_prep'
RETURNING id
