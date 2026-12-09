import { Pool } from 'pg';
import { ulid } from 'ulid';

import {
  DATABASE_LANE_POSTGRES_TIMEOUTS,
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';

/**
 * The append-only split (#298/#393) is a property of PostgreSQL roles, so it
 * is only provable here: a runtime role with DML on every table except
 * UPDATE/DELETE/TRUNCATE on organization_audit_events and usage_records, whose
 * two permitted mutations run through SECURITY DEFINER functions owned by the
 * owner role. Role names are test-local; the statements mirror
 * ops/postgres/provision-roles.sql.
 */

const OWNER_ROLE = 'aihub_append_only_test_owner';
const RUNTIME_ROLE = 'aihub_append_only_test_runtime';
const RUNTIME_PASSWORD = 'append-only-lane-password';
const ORGANIZATION_ID = 'org_append_only_lane';

let admin: Pool;
let runtime: Pool;
let adminUser = '';
let actorId = '';
let targetAccountId = '';

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code);
  }
  return undefined;
}

async function insertAuditEvent(
  pool: Pool,
  overrides: {
    readonly targetId?: string;
    readonly targetLabel?: string | null;
    readonly targetType?: string;
  } = {},
): Promise<string> {
  const id = `oae_${ulid()}`;
  await pool.query(
    `INSERT INTO organization_audit_events (
       id, organization_id, actor_user_account_id, action, outcome,
       target_type, target_id, target_label, detail, request_id, occurred_at
     ) VALUES ($1, $2, $3, 'membership.role_changed', 'applied', $4, $5, $6, $7, $8, now())`,
    [
      id,
      ORGANIZATION_ID,
      actorId,
      overrides.targetType ?? 'membership',
      overrides.targetId ?? targetAccountId,
      overrides.targetLabel ?? 'bob',
      JSON.stringify({ fromRole: 'member', toRole: 'admin' }),
      `req_${ulid()}`,
    ],
  );
  return id;
}

async function insertUsageRecord(
  pool: Pool,
  requestId: string,
  createdAt: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO usage_records (
       request_id, organization_id, api_key_id, service, operation, environment,
       outcome, http_status, metering_status, total_ms, created_at
     ) VALUES ($1, $2, 'key_lane', 'writing', 'writing.grade', 'production',
       'success', 200, 'complete', 1, $3)`,
    [requestId, ORGANIZATION_ID, createdAt],
  );
}

async function dropTestRoles(): Promise<void> {
  for (const role of [RUNTIME_ROLE, OWNER_ROLE]) {
    const existing = await admin.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
      [role],
    );
    if (existing.rows[0]?.exists === true) {
      await admin.query(`DROP OWNED BY ${role}`);
    }
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  }
}

beforeAll(async () => {
  admin = createTestPool();
  const currentUser = await admin.query<{ current_user: string }>(
    'SELECT current_user',
  );
  adminUser = currentUser.rows[0]?.current_user ?? '';

  await admin.query(
    `ALTER FUNCTION public.redact_account_audit_events(text[], text) OWNER TO "${adminUser}"`,
  );
  await admin.query(
    `ALTER FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) OWNER TO "${adminUser}"`,
  );
  await dropTestRoles();
  await admin.query(
    `CREATE ROLE ${OWNER_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${RUNTIME_PASSWORD}'`,
  );
  await admin.query(
    `CREATE ROLE ${RUNTIME_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${RUNTIME_PASSWORD}'`,
  );

  // The functions run as their owner; in production the owner created the
  // tables, here it holds the same DML the owner role would have by ownership.
  await admin.query(
    `GRANT USAGE ON SCHEMA public TO ${OWNER_ROLE}, ${RUNTIME_ROLE}`,
  );
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${OWNER_ROLE}, ${RUNTIME_ROLE}`,
  );
  await admin.query(
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${OWNER_ROLE}, ${RUNTIME_ROLE}`,
  );
  await admin.query(
    `ALTER FUNCTION public.redact_account_audit_events(text[], text) OWNER TO ${OWNER_ROLE}`,
  );
  await admin.query(
    `ALTER FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) OWNER TO ${OWNER_ROLE}`,
  );
  await admin.query(
    `REVOKE EXECUTE ON FUNCTION public.redact_account_audit_events(text[], text) FROM PUBLIC`,
  );
  await admin.query(
    `REVOKE EXECUTE ON FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) FROM PUBLIC`,
  );
  await admin.query(
    `GRANT EXECUTE ON FUNCTION public.redact_account_audit_events(text[], text) TO ${RUNTIME_ROLE}`,
  );
  await admin.query(
    `GRANT EXECUTE ON FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) TO ${RUNTIME_ROLE}`,
  );
  await admin.query(
    `REVOKE UPDATE, DELETE, TRUNCATE ON public.organization_audit_events, public.usage_records FROM ${RUNTIME_ROLE}`,
  );

  const runtimeUrl = new URL(testDatabaseUrl());
  runtimeUrl.username = RUNTIME_ROLE;
  runtimeUrl.password = RUNTIME_PASSWORD;
  runtime = new Pool({
    connectionString: runtimeUrl.toString(),
    max: 2,
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
});

beforeEach(async () => {
  await resetIdentityTables(admin);
  await admin.query('DELETE FROM usage_records WHERE organization_id = $1', [
    ORGANIZATION_ID,
  ]);
  await admin.query(
    'INSERT INTO organizations (id, name, status) VALUES ($1, $2, $3)',
    [ORGANIZATION_ID, 'Append Only Lane', 'active'],
  );
  actorId = `usr_${ulid()}`;
  targetAccountId = `usr_${ulid()}`;
  await admin.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', now(), now()), ($3, $4, 'active', now(), now())`,
    [
      actorId,
      `actor-${actorId.slice(4, 16).toLowerCase()}`,
      targetAccountId,
      `target-${targetAccountId.slice(4, 16).toLowerCase()}`,
    ],
  );
});

afterAll(async () => {
  if (adminUser.length > 0) {
    await admin.query(
      `ALTER FUNCTION public.redact_account_audit_events(text[], text) OWNER TO "${adminUser}"`,
    );
    await admin.query(
      `ALTER FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) OWNER TO "${adminUser}"`,
    );
  }
  await runtime.end();
  await dropTestRoles();
  await admin.end();
});

describe('append-only runtime role privileges', () => {
  it('refuses UPDATE, DELETE and TRUNCATE on both append-only tables with 42501', async () => {
    const eventId = await insertAuditEvent(admin);
    await insertUsageRecord(admin, `req_${ulid()}`, '2020-01-01T00:00:00.000Z');

    const statements = [
      `UPDATE organization_audit_events SET target_label = NULL WHERE id = '${eventId}'`,
      `DELETE FROM organization_audit_events WHERE id = '${eventId}'`,
      'TRUNCATE organization_audit_events',
      `UPDATE usage_records SET outcome = 'client_error' WHERE organization_id = '${ORGANIZATION_ID}'`,
      `DELETE FROM usage_records WHERE organization_id = '${ORGANIZATION_ID}'`,
      'TRUNCATE usage_records',
    ];

    for (const statement of statements) {
      let caught: unknown;
      try {
        await runtime.query(statement);
      } catch (error) {
        caught = error;
      }
      expect({ statement, code: errorCode(caught) }).toEqual({
        statement,
        code: '42501',
      });
    }
  });

  it('allows INSERT and SELECT on both append-only tables', async () => {
    const eventId = await insertAuditEvent(runtime);
    const requestId = `req_${ulid()}`;
    await insertUsageRecord(runtime, requestId, '2026-01-01T00:00:00.000Z');

    const events = await runtime.query<{ id: string }>(
      'SELECT id FROM organization_audit_events WHERE id = $1',
      [eventId],
    );
    const usage = await runtime.query<{ request_id: string }>(
      'SELECT request_id FROM usage_records WHERE request_id = $1',
      [requestId],
    );

    expect(events.rows).toEqual([{ id: eventId }]);
    expect(usage.rows).toEqual([{ request_id: requestId }]);
  });

  it('redacts audit labels when the runtime role calls the redaction function', async () => {
    const eventId = await insertAuditEvent(runtime, {
      targetId: targetAccountId,
      targetLabel: 'bob',
    });

    const result = await runtime.query<{ redacted_count: number }>(
      'SELECT public.redact_account_audit_events($1::text[], $2) AS redacted_count',
      [[], targetAccountId],
    );

    expect(result.rows[0]?.redacted_count).toBe(1);
    const after = await admin.query<{ target_label: string | null }>(
      'SELECT target_label FROM organization_audit_events WHERE id = $1',
      [eventId],
    );
    expect(after.rows[0]?.target_label).toBeNull();
  });

  it('prunes only records older than the function-computed 13-month cutoff', async () => {
    const expiredId = `req_${ulid()}`;
    const retainedId = `req_${ulid()}`;
    await insertUsageRecord(admin, expiredId, '2020-01-01T00:00:00.000Z');
    await insertUsageRecord(runtime, retainedId, '2099-01-01T00:00:00.000Z');

    const result = await runtime.query<{
      created_at: Date;
      request_id: string;
    }>(
      'SELECT created_at, request_id FROM public.prune_expired_usage_records($1, $2, $3)',
      [1000, null, null],
    );

    expect(result.rows.map((row) => row.request_id)).toEqual([expiredId]);
    const remaining = await admin.query<{ request_id: string }>(
      'SELECT request_id FROM usage_records WHERE request_id = $1',
      [retainedId],
    );
    expect(remaining.rows).toEqual([{ request_id: retainedId }]);
  });

  it('fails closed when a public function is owned by another role', async () => {
    // The ownership check from ops/postgres/provision-roles.sql, with the
    // lane admin user standing in for the tier owner role: on the lane
    // database every migrated object belongs to the admin user.
    const ownershipCheck = `
      DO $$
      DECLARE
        owner_oid oid := (SELECT oid FROM pg_roles WHERE rolname = '${adminUser}');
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
          RAISE EXCEPTION 'objects in schema public not owned by ${adminUser}: %', offending;
        END IF;
      END
      $$;
    `;
    try {
      // Stand the two functions back under the expected owner, then plant a
      // function owned by the runtime role (a restore run as another role).
      await admin.query(
        `ALTER FUNCTION public.redact_account_audit_events(text[], text) OWNER TO "${adminUser}"`,
      );
      await admin.query(
        `ALTER FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) OWNER TO "${adminUser}"`,
      );
      await admin.query(
        'CREATE FUNCTION public.append_only_wrong_owner() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
      );
      await admin.query(
        `ALTER FUNCTION public.append_only_wrong_owner() OWNER TO ${RUNTIME_ROLE}`,
      );

      await expect(admin.query(ownershipCheck)).rejects.toThrow(
        /append_only_wrong_owner/,
      );

      await admin.query('DROP FUNCTION public.append_only_wrong_owner()');
      await expect(admin.query(ownershipCheck)).resolves.toBeDefined();
    } finally {
      await admin.query(
        'DROP FUNCTION IF EXISTS public.append_only_wrong_owner()',
      );
      await admin.query(
        `ALTER FUNCTION public.redact_account_audit_events(text[], text) OWNER TO ${OWNER_ROLE}`,
      );
      await admin.query(
        `ALTER FUNCTION public.prune_expired_usage_records(integer, timestamptz, text) OWNER TO ${OWNER_ROLE}`,
      );
    }
  });
});
