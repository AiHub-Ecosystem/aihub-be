import Redis from 'ioredis';
import { Pool } from 'pg';

/**
 * Connection helpers for the database-backed lane.
 *
 * The lane runs against disposable databases cloned from its migration
 * template; its global setup drops and recreates only the fixed lane database
 * names on every run.
 */

/**
 * The lane's single default, matching the `postgres` service in
 * `docker-compose.yml` and the service credentials in the CI database job.
 * Override it with `DB_LANE_ADMIN_URL` to point the lane elsewhere.
 */
const DEFAULT_ADMIN_URL = 'postgres://aihub:change-me@localhost:5432/aihub';
export const DEFAULT_TEST_DATABASE_NAME = 'aihub_db_lane';
export const SANDBOX_TEST_DATABASE_NAME = 'aihub_sandbox_db_lane';
export const DATABASE_LANE_POSTGRES_TIMEOUTS = {
  connectionTimeoutMillis: 10_000,
  query_timeout: 30_000,
  statement_timeout: 25_000,
  lock_timeout: 15_000,
};
const configuredTestDatabaseName = process.env['DB_LANE_DATABASE_NAME']?.trim();
const TEST_DATABASE_NAME =
  configuredTestDatabaseName !== undefined &&
  configuredTestDatabaseName.length > 0
    ? configuredTestDatabaseName
    : DEFAULT_TEST_DATABASE_NAME;

if (
  TEST_DATABASE_NAME !== DEFAULT_TEST_DATABASE_NAME &&
  TEST_DATABASE_NAME !== 'aihub_tenant_isolation_lane'
) {
  throw new Error(
    'DB_LANE_DATABASE_NAME must be aihub_db_lane or aihub_tenant_isolation_lane',
  );
}

export function adminDatabaseUrl(): string {
  const configured = process.env['DB_LANE_ADMIN_URL']?.trim();
  return configured !== undefined && configured.length > 0
    ? configured
    : DEFAULT_ADMIN_URL;
}

/**
 * Host and database only. The admin URL carries a password, so it never
 * reaches an error message or a log line.
 */
export function adminTarget(): string {
  const admin = new URL(adminDatabaseUrl());
  return `${admin.host}${admin.pathname}`;
}

export function testDatabaseUrl(): string {
  const admin = new URL(adminDatabaseUrl());
  admin.pathname = `/${TEST_DATABASE_NAME}`;
  return admin.toString();
}

export type TenantIsolationDatabaseRole =
  | 'aihub_production_runtime'
  | 'aihub_sandbox_reader';

export function testDatabaseUrlAsRole(
  role: TenantIsolationDatabaseRole,
): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

export function testDatabaseUrlForRequestRole(): string {
  return TEST_DATABASE_NAME === 'aihub_tenant_isolation_lane'
    ? testDatabaseUrlAsRole('aihub_production_runtime')
    : testDatabaseUrl();
}

export function sandboxTestDatabaseUrl(): string {
  const admin = new URL(adminDatabaseUrl());
  admin.pathname = `/${SANDBOX_TEST_DATABASE_NAME}`;
  return admin.toString();
}

export { TEST_DATABASE_NAME };

export function createTestPool(): Pool {
  return new Pool({
    connectionString: testDatabaseUrl(),
    max: 4,
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
}

export function createSandboxTestPool(): Pool {
  return new Pool({
    connectionString: sandboxTestDatabaseUrl(),
    max: 4,
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
}

export function sandboxTestRedisUrl(): string {
  const configured = process.env['SANDBOX_TEST_REDIS_URL']?.trim() ?? '';
  const url = new URL(
    configured === '' ? 'redis://127.0.0.1:6379/14' : configured,
  );
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    url.protocol !== 'redis:' ||
    !['localhost', '127.0.0.1', '::1'].includes(hostname) ||
    url.pathname !== '/14' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error(
      'SANDBOX_TEST_REDIS_URL must use a loopback Redis database 14 without credentials',
    );
  }
  return url.toString();
}

export function createSandboxTestRedis(): Redis {
  const redis = new Redis(sandboxTestRedisUrl(), {
    commandTimeout: 1_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  redis.on('error', () => undefined);
  return redis;
}

/**
 * Empties every table the identity slices write to. `RESTART IDENTITY CASCADE`
 * keeps one test's rows from deciding another's outcome, which matters here
 * because the invariants under test are about durable state.
 */
export async function resetIdentityTables(pool: Pool): Promise<void> {
  await pool.query(`
    TRUNCATE TABLE
      security_journal,
      organization_audit_events,
      email_daily_send_budgets,
      notification_events,
      auth_email_recipient_rate_limits,
      auth_registration_attempt_counters,
      undeliverable_recipients,
      resend_webhook_events,
      email_delivery_requests,
      user_mfa_recovery_codes,
      user_mfa_factors,
      api_keys,
      organization_invitations,
      organization_members,
      user_account_status_audits,
      user_avatar_audits,
      avatar_pending_publications,
      web_sessions,
      auth_identities,
      user_accounts,
      organizations
    RESTART IDENTITY CASCADE
  `);
}

/**
 * Waits until PostgreSQL reports a backend blocked by `holderPid` and returns
 * that waiting backend's pid.
 *
 * This replaces a sleep-then-assert: a timing check is only ever evidence in
 * the green direction, and would pass for an implementation that never locked
 * but happened to be slow.
 */
export async function waitForBlockedBy(
  pool: Pool,
  holderPid: number | undefined,
  timeoutMs = 5_000,
): Promise<number> {
  if (holderPid === undefined) {
    throw new Error('the holding connection reported no backend pid');
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const blocked = await pool.query<{ pid: number }>(
      `SELECT pid
       FROM pg_stat_activity
       WHERE $1 = ANY (pg_blocking_pids(pid))
       LIMIT 1`,
      [holderPid],
    );
    const waitingPid = blocked.rows[0]?.pid;
    if (waitingPid !== undefined) {
      return waitingPid;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(
    `no backend became blocked by pid ${holderPid} within ${timeoutMs}ms`,
  );
}
