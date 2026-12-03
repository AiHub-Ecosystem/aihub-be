ALTER TABLE dispatch_attempts
  ADD COLUMN environment text NOT NULL DEFAULT 'production'
  CHECK (environment IN ('production', 'sandbox'));

CREATE INDEX dispatch_attempts_suspension_drain_idx -- squawk-ignore require-concurrent-index-creation -- transactional migration runner; deployment pause keeps the write lock bounded; approved: #399
  ON dispatch_attempts (operation, environment, created_at)
  WHERE outcome IS NULL OR outcome = 'outcome_unknown';

CREATE TABLE operation_suspensions (
  operation text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('production', 'sandbox')),
  suspended boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (operation, environment)
);

CREATE TABLE operation_suspension_audits (
  id uuid PRIMARY KEY,
  operation text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('production', 'sandbox')),
  previous_state text NOT NULL CHECK (previous_state IN ('enabled', 'suspended')),
  new_state text NOT NULL CHECK (new_state IN ('enabled', 'suspended')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  actor_user_account_id text NOT NULL REFERENCES user_accounts(id) ON DELETE RESTRICT,
  actor_source text NOT NULL CHECK (actor_source = 'self_declared_operator'),
  request_id text NOT NULL,
  occurred_at timestamptz NOT NULL
);

CREATE INDEX operation_suspension_audits_actor_idx
  ON operation_suspension_audits (actor_user_account_id);

CREATE INDEX operation_suspension_audits_target_idx
  ON operation_suspension_audits (operation, environment, occurred_at);

CREATE FUNCTION operation_suspension_audits_append_only()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'operation_suspension_audits is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER operation_suspension_audits_append_only
  BEFORE UPDATE OR DELETE ON operation_suspension_audits
  FOR EACH ROW
  EXECUTE FUNCTION operation_suspension_audits_append_only();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_sandbox_reader') THEN
    GRANT SELECT ON operation_suspensions TO aihub_sandbox_reader;
  END IF;
END;
$$;
