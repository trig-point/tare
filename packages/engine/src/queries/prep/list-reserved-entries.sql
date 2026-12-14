SELECT container.eaten_entry_client_id AS client_id
FROM prep_containers container
JOIN intake_entries entry ON entry.user_id = container.user_id AND entry.client_id = container.eaten_entry_client_id
WHERE container.user_id = :user_id AND container.state = 'eaten' AND entry.day = :day
