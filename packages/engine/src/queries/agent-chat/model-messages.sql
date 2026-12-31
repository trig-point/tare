SELECT role, content FROM agent_chat_messages
WHERE chat_id = :chat_id AND id > :history_from AND role IN ('user', 'assistant')
ORDER BY id DESC LIMIT :message_limit;
