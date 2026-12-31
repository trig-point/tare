INSERT INTO agent_chats (user_id, local_day, definition, history)
VALUES (:user_id, :local_day, :definition, :history)
RETURNING *;
