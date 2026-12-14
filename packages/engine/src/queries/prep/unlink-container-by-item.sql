UPDATE prep_containers SET planned_item_id = NULL, revision = revision + 1
WHERE user_id = :user_id AND planned_item_id = :planned_item_id AND state IN ('planned_prep', 'fridge')
RETURNING id
