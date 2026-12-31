CREATE TABLE agent_chat_deletions (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  PRIMARY KEY (user_id, address, conversation_id)
) STRICT;

ALTER TABLE agent_chats ADD COLUMN remote_address TEXT;
