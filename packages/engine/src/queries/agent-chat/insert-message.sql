INSERT INTO agent_chat_messages (chat_id, role, content)
VALUES (:chat_id, :role, :content) RETURNING id;
