INSERT OR IGNORE INTO agent_chat_deletions (user_id, address, conversation_id)
VALUES (:user_id, :address, :conversation_id);
