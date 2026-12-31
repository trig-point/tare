DELETE FROM agent_chat_deletions
WHERE user_id = :user_id AND address = :address AND conversation_id = :conversation_id;
