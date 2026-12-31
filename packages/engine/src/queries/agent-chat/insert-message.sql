INSERT INTO agent_chat_messages (chat_id, role, content, created_at)
VALUES (:chat_id, :role, :content, :created_at) RETURNING id;
