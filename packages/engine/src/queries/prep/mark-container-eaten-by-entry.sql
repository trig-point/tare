UPDATE prep_containers SET state = 'eaten', revision = revision + 1, eaten_entry_client_id = :client_id
WHERE user_id = :user_id AND id = :id AND state = 'fridge'
RETURNING id
