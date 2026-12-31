SELECT result FROM agent_chat_tool_calls WHERE turn_id = :turn_id AND call_id = :call_id LIMIT 1;
