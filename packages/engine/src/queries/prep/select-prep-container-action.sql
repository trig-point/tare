SELECT action, container_id, request_hash, result FROM prep_container_actions
WHERE user_id = :user_id AND mutation_id = :mutation_id
