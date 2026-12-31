SELECT id, role, content FROM agent_chat_messages
WHERE chat_id = :chat_id AND id > :after_id
ORDER BY id;
