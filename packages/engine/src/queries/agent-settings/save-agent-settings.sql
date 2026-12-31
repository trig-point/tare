INSERT INTO agent_settings (user_id, driver, address, model, api_key_envelope)
VALUES (:user_id, 'own_key', :address, :model, :api_key_envelope)
ON CONFLICT (user_id) DO UPDATE SET
  address = excluded.address,
  model = excluded.model,
  api_key_envelope = CASE
    WHEN agent_settings.address = :address
      THEN coalesce(:api_key_envelope, agent_settings.api_key_envelope)
    ELSE :api_key_envelope
  END;
