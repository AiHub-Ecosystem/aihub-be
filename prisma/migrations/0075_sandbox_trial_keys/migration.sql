ALTER TABLE api_keys
  ADD COLUMN trial_user_id TEXT,
  ADD COLUMN trial_caller_group TEXT,
  ADD CONSTRAINT api_keys_trial_binding_check CHECK (
    (trial_user_id IS NULL AND trial_caller_group IS NULL)
    OR (trial_user_id IS NOT NULL AND trial_caller_group IS NOT NULL
        AND expires_at IS NOT NULL
        AND allowed_environments = ARRAY['sandbox']::text[]
        AND scopes = ARRAY['trial.restricted']::text[])
  ) NOT VALID;

ALTER TABLE sandbox_dispatch_reservations ADD COLUMN api_key_id TEXT;

-- The restricted reader is provisioned on Production, but not in fresh databases.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_sandbox_reader') THEN
    GRANT SELECT (trial_user_id) ON api_keys TO aihub_sandbox_reader;
  END IF;
END
$$;
