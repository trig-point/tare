INSERT INTO agent_chats (user_id, local_day, definition, updated_at)
VALUES (:user_id, :local_day, :definition, :updated_at)
RETURNING *;
