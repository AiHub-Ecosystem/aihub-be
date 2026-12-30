-- Provision AIHUB PostgreSQL roles, databases and grants (#298).
--
-- Run with psql as the instance superuser, connected to the maintenance
-- database, with every password passed as a variable (this file holds no
-- secret):
--   psql -h <host> -p <port> -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -v production_owner_password=<pw> \
--     -v production_runtime_password=<pw> \
--     -v sandbox_owner_password=<pw> \
--     -v sandbox_runtime_password=<pw> \
--     -v sandbox_reader_password=<pw> \
--     -v email_budget_password=<pw> \
--     -v email_wal_production_password=<pw> \
--     -v email_wal_sandbox_password=<pw> \
--     -v monitoring_password=<pw> \
--     -f ops/postgres/provision-roles.sql
--
-- Idempotent where PostgreSQL allows it: roles and databases are created only
-- when absent, and every ALTER/GRANT/REVOKE can be re-applied. Re-running sets
-- each role password to the -v value passed, so pass the current passwords.
-- Re-run this script after any migration that adds a table or column the
-- narrow logins (sandbox reader, email budget) need, and after adding a table
-- to either database so existing-object grants reach it. Re-run after Prisma
-- db sign creates prisma.signatures, so runtime clients can verify the contract.

-- Roles -----------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_production_owner') THEN
    CREATE ROLE aihub_production_owner;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_sandbox_owner') THEN
    CREATE ROLE aihub_sandbox_owner;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_production_runtime') THEN
    CREATE ROLE aihub_production_runtime;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_sandbox_runtime') THEN
    CREATE ROLE aihub_sandbox_runtime;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_sandbox_reader') THEN
    CREATE ROLE aihub_sandbox_reader;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_email_budget') THEN
    CREATE ROLE aihub_email_budget;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_email_wal_production') THEN
    CREATE ROLE aihub_email_wal_production;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_email_wal_sandbox') THEN
    CREATE ROLE aihub_email_wal_sandbox;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aihub_monitoring') THEN
    CREATE ROLE aihub_monitoring;
  END IF;
END
$$;

ALTER ROLE aihub_production_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'production_owner_password';
ALTER ROLE aihub_sandbox_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'sandbox_owner_password';
ALTER ROLE aihub_production_runtime WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'production_runtime_password';
ALTER ROLE aihub_sandbox_runtime WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'sandbox_runtime_password';
ALTER ROLE aihub_sandbox_reader WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'sandbox_reader_password';
ALTER ROLE aihub_email_budget WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'email_budget_password';
ALTER ROLE aihub_monitoring WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'monitoring_password';

-- Email WAL logins keep REPLICATION and read replication-slot health.
ALTER ROLE aihub_email_wal_production WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE REPLICATION NOBYPASSRLS PASSWORD :'email_wal_production_password';
ALTER ROLE aihub_email_wal_sandbox WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE REPLICATION NOBYPASSRLS PASSWORD :'email_wal_sandbox_password';
GRANT pg_monitor TO aihub_email_wal_production;
GRANT pg_monitor TO aihub_email_wal_sandbox;

-- Databases -------------------------------------------------------------------

SELECT 'CREATE DATABASE aihub OWNER aihub_production_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'aihub') \gexec

SELECT 'CREATE DATABASE aihub_sandbox OWNER aihub_sandbox_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'aihub_sandbox') \gexec

ALTER DATABASE aihub OWNER TO aihub_production_owner;
ALTER DATABASE aihub_sandbox OWNER TO aihub_sandbox_owner;

DO $$
DECLARE
  db record;
BEGIN
  FOR db IN SELECT datname FROM pg_database LOOP
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', db.datname);
  END LOOP;
END
$$;

GRANT CONNECT ON DATABASE aihub TO
  aihub_production_owner,
  aihub_production_runtime,
  aihub_sandbox_reader,
  aihub_email_budget,
  aihub_email_wal_production,
  aihub_monitoring;
GRANT CONNECT ON DATABASE aihub_sandbox TO
  aihub_sandbox_owner,
  aihub_sandbox_runtime,
  aihub_email_wal_sandbox,
  aihub_monitoring;

-- Production database ---------------------------------------------------------

\connect aihub

ALTER SCHEMA public OWNER TO aihub_production_owner;
GRANT USAGE ON SCHEMA public TO aihub_production_runtime;

SET ROLE aihub_production_owner;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aihub_production_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO aihub_production_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO aihub_production_runtime;
RESET ROLE;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aihub_production_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aihub_production_runtime;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO aihub_production_runtime;

DO $$
BEGIN
  IF to_regclass('prisma.signatures') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE ON SCHEMA prisma TO aihub_production_runtime, aihub_sandbox_reader, aihub_email_budget';
    EXECUTE 'GRANT SELECT ON TABLE prisma.signatures TO aihub_production_runtime, aihub_sandbox_reader, aihub_email_budget';
  END IF;
END
$$;

-- Append-only tables: INSERT/SELECT only for the runtime role (#393).
DO $$
BEGIN
  IF to_regclass('public.organization_audit_events') IS NOT NULL THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.organization_audit_events FROM aihub_production_runtime';
  END IF;
  IF to_regclass('public.usage_records') IS NOT NULL THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.usage_records FROM aihub_production_runtime';
  END IF;
  IF to_regclass('public.undelivered_responses') IS NOT NULL THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.undelivered_responses FROM aihub_production_runtime';
  END IF;
  -- The Security journal is write-only for the runtime role: the host shipper
  -- reads and marks rows through the owner role (ADR-0278).
  IF to_regclass('public.security_journal') IS NOT NULL THEN
    EXECUTE 'REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM aihub_production_runtime';
  END IF;
END
$$;

-- Narrow logins, reproduced exactly (docs/operations/deploy-vps.md, migrations
-- 0075 and 0088); guarded so the script also runs before those tables exist.
GRANT USAGE ON SCHEMA public TO aihub_sandbox_reader;
GRANT USAGE ON SCHEMA public TO aihub_email_budget;

DO $$
BEGIN
  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations'
      AND column_name = ANY (ARRAY['id', 'status', 'entitlements', 'rate_limit_rpm', 'max_concurrent', 'monthly_request_quota', 'hard_stop_on_quota', 'created_by_user_account_id'])
  ) = 8 THEN
    EXECUTE 'GRANT SELECT (id, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_by_user_account_id) ON public.organizations TO aihub_sandbox_reader';
  END IF;
  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'api_keys'
      AND column_name = ANY (ARRAY['id', 'organization_id', 'key_hash', 'status', 'scopes', 'allowed_environments', 'expires_at', 'last_used_at'])
  ) = 8 THEN
    EXECUTE 'GRANT SELECT (id, organization_id, key_hash, status, scopes, allowed_environments, expires_at, last_used_at), UPDATE (last_used_at) ON public.api_keys TO aihub_sandbox_reader';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'api_keys' AND column_name = 'trial_user_id'
  ) THEN
    EXECUTE 'GRANT SELECT (trial_user_id) ON public.api_keys TO aihub_sandbox_reader';
  END IF;
  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organization_identity_configs'
      AND column_name = ANY (ARRAY['organization_id', 'issuer', 'jwks_url', 'public_keys_jwks', 'allowed_algorithms', 'max_assertion_ttl_seconds', 'status', 'jwks_cache_version'])
  ) = 8 THEN
    EXECUTE 'GRANT SELECT (organization_id, issuer, jwks_url, public_keys_jwks, allowed_algorithms, max_assertion_ttl_seconds, status, jwks_cache_version) ON public.organization_identity_configs TO aihub_sandbox_reader';
  END IF;
  IF to_regclass('public.operation_suspensions') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON public.operation_suspensions TO aihub_sandbox_reader';
  END IF;
  -- Row policies from migration 0115 limit these updates to Sandbox steps.
  IF to_regclass('public.end_user_erasure_steps') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT (operation_id, organization_id, end_user_id, status, fence_started_at, created_at, completed_at), UPDATE (status, completed_at, updated_at) ON public.end_user_erasure_workflows TO aihub_sandbox_reader';
    EXECUTE 'GRANT SELECT, UPDATE (status, attempts, last_error_code, completion_evidence, cursor, claim_token, claimed_by, lease_expires_at, not_before, updated_at) ON public.end_user_erasure_steps TO aihub_sandbox_reader';
  END IF;
  IF to_regclass('public.email_daily_send_budgets') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.email_daily_send_budgets TO aihub_email_budget';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'aihub_email_delivery') THEN
    EXECUTE 'ALTER PUBLICATION aihub_email_delivery OWNER TO aihub_production_owner';
  END IF;
END
$$;

-- Fail closed on wrong ownership: a SECURITY DEFINER function runs as its
-- owner, so any public object not owned by the owner role (e.g. after a
-- restore or migration run as the postgres superuser) would run with the
-- wrong rights. Do not reassign automatically; the operator fixes ownership.
-- Extension objects are excluded: they are installed by the superuser by
-- design (e.g. pg_stat_statements in ops/monitoring/).
DO $$
DECLARE
  owner_oid oid := (SELECT oid FROM pg_roles WHERE rolname = 'aihub_production_owner');
  offending text;
BEGIN
  SELECT string_agg(format('%s public.%s', kind, name), ', ' ORDER BY kind, name)
  INTO offending
  FROM (
    SELECT
      CASE c.relkind
        WHEN 'S' THEN 'sequence'
        WHEN 'v' THEN 'view'
        WHEN 'm' THEN 'materialized view'
        WHEN 'f' THEN 'foreign table'
        ELSE 'table'
      END AS kind,
      c.relname AS name
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND c.relowner <> owner_oid
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend AS d
        WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'e'
      )
    UNION ALL
    SELECT
      'function',
      p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
    FROM pg_proc AS p
    JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner <> owner_oid
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend AS d
        WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
      )
  ) AS objects;
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'objects in schema public not owned by aihub_production_owner: %', offending;
  END IF;
END
$$;

-- Sandbox database ------------------------------------------------------------

\connect aihub_sandbox

ALTER SCHEMA public OWNER TO aihub_sandbox_owner;
GRANT USAGE ON SCHEMA public TO aihub_sandbox_runtime;

SET ROLE aihub_sandbox_owner;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aihub_sandbox_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO aihub_sandbox_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO aihub_sandbox_runtime;
RESET ROLE;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aihub_sandbox_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aihub_sandbox_runtime;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO aihub_sandbox_runtime;

DO $$
BEGIN
  IF to_regclass('prisma.signatures') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE ON SCHEMA prisma TO aihub_sandbox_runtime';
    EXECUTE 'GRANT SELECT ON TABLE prisma.signatures TO aihub_sandbox_runtime';
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regclass('public.organization_audit_events') IS NOT NULL THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.organization_audit_events FROM aihub_sandbox_runtime';
  END IF;
  IF to_regclass('public.usage_records') IS NOT NULL THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.usage_records FROM aihub_sandbox_runtime';
  END IF;
  IF to_regclass('public.undelivered_responses') IS NOT NULL THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.undelivered_responses FROM aihub_sandbox_runtime';
  END IF;
  -- The Security journal is write-only for the runtime role: the host shipper
  -- reads and marks rows through the owner role (ADR-0278).
  IF to_regclass('public.security_journal') IS NOT NULL THEN
    EXECUTE 'REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM aihub_sandbox_runtime';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'aihub_email_delivery') THEN
    EXECUTE 'ALTER PUBLICATION aihub_email_delivery OWNER TO aihub_sandbox_owner';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'aihub_sandbox_email_delivery') THEN
    EXECUTE 'ALTER PUBLICATION aihub_sandbox_email_delivery OWNER TO aihub_sandbox_owner';
  END IF;
END
$$;

-- Fail closed on wrong ownership, as in the production section above.
DO $$
DECLARE
  owner_oid oid := (SELECT oid FROM pg_roles WHERE rolname = 'aihub_sandbox_owner');
  offending text;
BEGIN
  SELECT string_agg(format('%s public.%s', kind, name), ', ' ORDER BY kind, name)
  INTO offending
  FROM (
    SELECT
      CASE c.relkind
        WHEN 'S' THEN 'sequence'
        WHEN 'v' THEN 'view'
        WHEN 'm' THEN 'materialized view'
        WHEN 'f' THEN 'foreign table'
        ELSE 'table'
      END AS kind,
      c.relname AS name
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND c.relowner <> owner_oid
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend AS d
        WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'e'
      )
    UNION ALL
    SELECT
      'function',
      p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
    FROM pg_proc AS p
    JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner <> owner_oid
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend AS d
        WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
      )
  ) AS objects;
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'objects in schema public not owned by aihub_sandbox_owner: %', offending;
  END IF;
END
$$;
