CREATE TABLE agent_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  local_day TEXT NOT NULL,
  definition TEXT,
  history_from INTEGER NOT NULL DEFAULT 0,
  progress TEXT,
  history TEXT NOT NULL CHECK (history IN ('local', 'remote'))
) STRICT;

CREATE TABLE agent_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES agent_chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'divider')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX agent_chat_messages_chat ON agent_chat_messages(chat_id, id);

CREATE TABLE agent_chat_turns (
  id INTEGER PRIMARY KEY REFERENCES agent_chat_messages(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL REFERENCES agent_chats(id) ON DELETE CASCADE,
  client_message_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'settling', 'finished')),
  progress TEXT,
  result TEXT,
  CHECK ((state = 'finished') = (result IS NOT NULL)),
  UNIQUE (chat_id, client_message_id)
) STRICT;
CREATE UNIQUE INDEX agent_chat_one_active_turn ON agent_chat_turns(chat_id)
  WHERE state IN ('running', 'settling');

CREATE TABLE agent_chat_tool_calls (
  turn_id INTEGER NOT NULL REFERENCES agent_chat_turns(id) ON DELETE CASCADE,
  call_id TEXT NOT NULL,
  result TEXT,
  PRIMARY KEY (turn_id, call_id)
) STRICT;
