SELECT chats.id, chats.card FROM agent_chats chats
WHERE NOT EXISTS (SELECT 1 FROM agent_chat_messages messages WHERE messages.chat_id = chats.id);
