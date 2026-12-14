UPDATE prep_containers SET state = 'discarded', planned_item_id = NULL, revision = revision + 1
WHERE user_id = :user_id AND id = :id AND state IN ('planned_prep', 'fridge', 'frozen')
RETURNING id
