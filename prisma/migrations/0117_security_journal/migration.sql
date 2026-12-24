-- The Security journal: one row per restrictive security act or Lift entry,
-- written in the act's own transaction and shipped off-database (ADR-0263,
-- ADR-0278).
--
-- It carries no foreign keys, so an erasure cannot block or cascade with a
-- journal row. `recorded_at` is the database clock at INSERT time, evaluated
-- after the subject row is locked, so entries for one subject order as they
-- committed. `shipped_at` stays NULL until the host shipper uploads the row.

CREATE TABLE security_journal (
  id              text PRIMARY KEY,
  act             text NOT NULL,
  organization_id text,
  user_account_id text,
  recorded_at     timestamptz(6) NOT NULL DEFAULT clock_timestamp(),
  state           jsonb NOT NULL,
  shipped_at      timestamptz(6)
);

-- The shipper selects only unshipped rows, ordered by recorded_at and id.
CREATE INDEX security_journal_unshipped_idx
  ON security_journal (recorded_at, id)
  WHERE shipped_at IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_production_runtime') THEN
    REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON security_journal FROM aihub_production_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_sandbox_runtime') THEN
    REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON security_journal FROM aihub_sandbox_runtime;
  END IF;
END
$$;
