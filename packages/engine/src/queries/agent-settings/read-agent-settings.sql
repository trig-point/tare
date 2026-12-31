SELECT driver, address, model, api_key_envelope, access_id_envelope, access_secret_envelope
FROM agent_settings WHERE user_id = :user_id;
