import { Client } from 'pg';

import {
  DEFAULT_TEST_DATABASE_NAME,
  SANDBOX_TEST_DATABASE_NAME,
  TEST_DATABASE_NAME,
  type TenantIsolationDatabaseRole,
  adminDatabaseUrl,
  testDatabaseUrl,
} from './database';
import { DATABASE_LANE_TEMPLATE_NAME } from './database-template';

const ROLE_COMMENT = 'AIHUB tenant-isolation test fixture';
const ROLE_NAMES: readonly TenantIsolationDatabaseRole[] = [
  'aihub_production_runtime',
  'aihub_sandbox_reader',
];
const DATABASE_NAMES = [
  DATABASE_LANE_TEMPLATE_NAME,
  DEFAULT_TEST_DATABASE_NAME,
  'aihub_tenant_isolation_lane',
  SANDBOX_TEST_DATABASE_NAME,
] as const;

function databaseUrl(name: string): string {
  const url = new URL(adminDatabaseUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function ensureRole(admin: Client, role: TenantIsolationDatabaseRole) {
  const result = await admin.query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS exists',
    [role],
  );
  if (result.rows[0]?.exists === true) return;

  await admin.query(
    `CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
  );
  await admin.query(`COMMENT ON ROLE ${role} IS '${ROLE_COMMENT}'`);
}

export async function prepareTenantIsolationTestRoles(
  admin: Client,
): Promise<void> {
  for (const role of ROLE_NAMES) await ensureRole(admin, role);

  const database = new Client({ connectionString: testDatabaseUrl() });
  await database.connect();
  try {
    await resetTenantIsolationTestRolePrivileges(database);
  } finally {
    await database.end();
  }
}

export async function resetTenantIsolationTestRolePrivileges(
  database: Client,
): Promise<void> {
  await database.query(
    'REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM aihub_production_runtime, aihub_sandbox_reader',
  );
  await database.query(
    'REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM aihub_production_runtime, aihub_sandbox_reader',
  );
  await database.query(
    'REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM aihub_production_runtime, aihub_sandbox_reader',
  );
  await database.query(
    'REVOKE ALL PRIVILEGES ON SCHEMA public FROM aihub_production_runtime, aihub_sandbox_reader',
  );
  await database.query(
    'GRANT USAGE ON SCHEMA public TO aihub_production_runtime, aihub_sandbox_reader',
  );
  await database.query(
    'GRANT USAGE ON SCHEMA prisma TO aihub_production_runtime, aihub_sandbox_reader',
  );
  await database.query(
    'GRANT SELECT ON TABLE prisma.signatures TO aihub_production_runtime, aihub_sandbox_reader',
  );
  await database.query(
    'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aihub_production_runtime',
  );
  await database.query(
    'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aihub_production_runtime',
  );
  await database.query(
    `GRANT SELECT (organization_id, issuer, jwks_url, public_keys_jwks,
      allowed_algorithms, max_assertion_ttl_seconds, status, jwks_cache_version)
     ON public.organization_identity_configs TO aihub_sandbox_reader`,
  );
  await database.query(
    'GRANT EXECUTE ON FUNCTION public.organization_identity_readiness_for_account(text), public.aihub_current_organization() TO aihub_production_runtime, aihub_sandbox_reader',
  );
  // Match ops/postgres/provision-roles.sql on the append-only tables.
  await database.query(
    'GRANT EXECUTE ON FUNCTION public.redact_account_audit_events(text[], text) TO aihub_production_runtime',
  );
  await database.query(
    'REVOKE UPDATE, DELETE, TRUNCATE ON public.organization_audit_events FROM aihub_production_runtime',
  );
  await database.query(
    'REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON public.security_journal FROM aihub_production_runtime',
  );
}

export async function releaseTenantIsolationTestRoles(
  admin: Client,
  closeClients: () => Promise<void>,
): Promise<void> {
  try {
    await closeClients();
  } finally {
    try {
      await admin.connect();
      if (TEST_DATABASE_NAME === 'aihub_tenant_isolation_lane') {
        const database = new Client({ connectionString: testDatabaseUrl() });
        await database.connect();
        try {
          await resetTenantIsolationTestRolePrivileges(database);
        } finally {
          await database.end();
        }
      } else {
        await dropTenantIsolationTestRoles(admin);
      }
    } finally {
      await admin.end().catch(() => undefined);
    }
  }
}

export async function dropTenantIsolationTestRoles(
  admin: Client,
): Promise<void> {
  const result = await admin.query<{
    oid: string;
    rolname: TenantIsolationDatabaseRole;
  }>(
    `SELECT rolname
            , oid
     FROM pg_catalog.pg_authid
     WHERE rolname = ANY($1::name[])
       AND pg_catalog.shobj_description(oid, 'pg_authid') = $2`,
    [ROLE_NAMES, ROLE_COMMENT],
  );

  const databases = await admin.query<{
    name: string;
    allowConnections: boolean;
  }>(
    `SELECT DISTINCT database.datname AS name,
                     database.datallowconn AS "allowConnections"
     FROM pg_catalog.pg_shdepend AS dependency
     INNER JOIN pg_catalog.pg_database AS database
       ON database.oid = dependency.dbid
     WHERE dependency.refclassid = 'pg_catalog.pg_authid'::regclass
       AND dependency.refobjid = ANY($1::oid[])
       AND database.datname = ANY($2::name[])`,
    [result.rows.map(({ oid }) => oid), DATABASE_NAMES],
  );

  for (const { name, allowConnections } of databases.rows) {
    if (!allowConnections) {
      await admin.query(
        `ALTER DATABASE ${quoteIdentifier(name)} WITH ALLOW_CONNECTIONS true`,
      );
    }
    const database = new Client({ connectionString: databaseUrl(name) });
    try {
      await database.connect();
      for (const { rolname } of result.rows) {
        await database.query(`DROP OWNED BY ${rolname}`);
      }
    } finally {
      await database.end().catch(() => undefined);
      if (!allowConnections) {
        await admin.query(
          `ALTER DATABASE ${quoteIdentifier(name)} WITH ALLOW_CONNECTIONS false`,
        );
      }
    }
  }

  for (const { rolname } of result.rows) {
    switch (rolname) {
      case 'aihub_production_runtime':
        await admin.query('DROP ROLE aihub_production_runtime');
        break;
      case 'aihub_sandbox_reader':
        await admin.query('DROP ROLE aihub_sandbox_reader');
        break;
    }
  }
}
