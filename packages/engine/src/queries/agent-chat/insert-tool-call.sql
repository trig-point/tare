INSERT INTO agent_chat_tool_calls (turn_id, call_id) VALUES (:turn_id, :call_id)
ON CONFLICT (turn_id, call_id) DO NOTHING;
