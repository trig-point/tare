INSERT INTO agent_settings
  (user_id, driver, address, model, api_key_envelope, access_id_envelope, access_secret_envelope)
VALUES (:user_id, :driver, :address, :model, :api_key_envelope, :access_id_envelope, :access_secret_envelope)
ON CONFLICT (user_id) DO UPDATE SET
  driver = excluded.driver,
  address = excluded.address,
  model = excluded.model,
  api_key_envelope = excluded.api_key_envelope,
  access_id_envelope = excluded.access_id_envelope,
  access_secret_envelope = excluded.access_secret_envelope;
