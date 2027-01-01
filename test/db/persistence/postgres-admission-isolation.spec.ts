import { performance } from 'node:perf_hooks';

import { Pool, type PoolClient } from 'pg';
import { ulid } from 'ulid';

import { getMetrics } from '@/common/observability/metrics/metrics';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { PostgresOrganizationIdentityConfigRepository } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-config.repository';
import { createSharedPrismaClients } from '@/modules/persistence/infrastructure/prisma-client';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { waitFor } from '../shared/wait-for';

const LOCK_SQL = `UPDATE aihub_admission_capacity_probe
  SET touched = touched + 1 WHERE id = 1`;
const GENERAL_CONNECTIONS = 3;
const ISSUER = 'https://identity.example.edu';

let admin: Pool;

beforeAll(async () => {
  admin = createTestPool();
  await admin.query(`CREATE TABLE aihub_admission_capacity_probe (
    id integer PRIMARY KEY, touched integer NOT NULL
  )`);
  await admin.query(
    'INSERT INTO aihub_admission_capacity_probe (id, touched) VALUES (1, 0)',
  );
});

afterAll(async () => {
  await admin.query('DROP TABLE IF EXISTS aihub_admission_capacity_probe');
  await admin.end();
});

async function seedIdentity() {
  const organizationId = `org_${ulid()}`;
  const key = generateOrganizationApiKey();
  await admin.query(
    `INSERT INTO organizations (id, name, entitlements)
     VALUES ($1, 'Admission isolation', ARRAY['writing'])`,
    [organizationId],
  );
  await admin.query(
    `INSERT INTO api_keys
       (id, organization_id, key_hash, key_prefix, name, scopes,
        allowed_environments, status)
     VALUES ($1, $2, decode($3, 'hex'), $4, 'Admission isolation',
             ARRAY['writing.grade'], ARRAY['production', 'sandbox'], 'active')`,
    [key.id, organizationId, key.hash, key.prefix],
  );
  await admin.query(
    `INSERT INTO organization_identity_configs
       (organization_id, issuer, jwks_url, allowed_algorithms,
        max_assertion_ttl_seconds, status)
     VALUES ($1, $2, $3, ARRAY['RS256'], 300, 'active')`,
    [organizationId, ISSUER, `${ISSUER}/.well-known/jwks.json`],
  );
  return { organizationId, key };
}

describe.each(['production', 'sandbox'] as const)(
  'PostgreSQL request-admission isolation (%s)',
  (databaseScope) => {
    it('keeps API-key and active-config reads available while every general connection waits on a row lock', async () => {
      const url = testDatabaseUrl();
      const clients = createSharedPrismaClients({
        databaseScope,
        databaseUrl: url,
        controlPlaneDatabaseUrl: url,
        controlPlaneReadDatabaseUrl: url,
        emailDailyBudgetDatabaseUrl: url,
        poolConnections: {
          runtime: 1,
          'control-plane': 1,
          'control-plane-read': 1,
          'email-daily-budget': 1,
        },
        admissionConnections: 1,
      });
      const general = clients.runtime.pool;
      if (!(general instanceof Pool)) {
        throw new Error('the shared client must use the managed pg pool');
      }
      const apiKeys = new PostgresApiKeyRepository(
        clients.admission.prisma,
        clients.controlPlane.prisma,
      );
      const configs = new PostgresOrganizationIdentityConfigRepository(
        clients.controlPlane.prisma,
        clients.controlPlaneRead.prisma,
        clients.admission.prisma,
      );
      let holder: PoolClient | undefined;
      let blocked:
        | Promise<readonly PromiseSettledResult<unknown>[]>
        | undefined;
      let ownerRead: Promise<unknown> | undefined;
      let organizationId: string | undefined;
      try {
        const seeded = await seedIdentity();
        organizationId = seeded.organizationId;

        // Warm the real Prisma contract, connection and query paths before
        // measuring pool isolation rather than a cold connection handshake.
        await clients.admission.checkConnection(1_000);
        await apiKeys.findByHash(seeded.key.hash);
        await configs.findActiveByOrganizationId(organizationId);
        await configs.findByOrganizationId(organizationId);

        expect(clients.runtime).toBe(clients.controlPlane);
        expect(clients.runtime).toBe(clients.controlPlaneRead);
        expect(clients.runtime).toBe(clients.emailDailyBudget);
        expect(clients.admission).not.toBe(clients.runtime);
        expect(general.options.max).toBe(GENERAL_CONNECTIONS);
        expect(clients.admission.pool.options.max).toBe(1);

        holder = await admin.connect();
        await holder.query('BEGIN');
        await holder.query(LOCK_SQL);
        let completed = 0;
        const updates = Array.from(
          { length: GENERAL_CONNECTIONS },
          async () => {
            try {
              return await general.query(LOCK_SQL);
            } finally {
              completed += 1;
            }
          },
        );
        blocked = Promise.allSettled(updates);
        expect(
          await waitFor(async () => {
            const result = await admin.query<{ blocked: number }>(
              `SELECT count(*)::int AS blocked FROM pg_stat_activity
               WHERE datname = current_database() AND application_name = $1
                 AND wait_event_type = 'Lock' AND query = $2`,
              [general.options.application_name, LOCK_SQL],
            );
            return result.rows[0]?.blocked === GENERAL_CONNECTIONS;
          }, 750),
        ).toBe(true);

        let ownerReadCompleted = false;
        ownerRead = configs.findByOrganizationId(organizationId).finally(() => {
          ownerReadCompleted = true;
        });
        // Attach its rejection handler before asserting so a failed regression
        // never leaves an unhandled acquisition-timeout rejection.
        const ownerOutcome = Promise.allSettled([ownerRead]);
        expect(await waitFor(() => general.waitingCount === 1, 150)).toBe(true);

        // real-timer-ok: #588 requires real PostgreSQL lookup latency, including pool acquisition, below 100 ms while general capacity is row-locked.
        const lookupStarted = performance.now();
        const authenticated = await apiKeys.findByHash(seeded.key.hash);
        const lookupMs = performance.now() - lookupStarted;
        expect(authenticated).toMatchObject({
          apiKeyId: seeded.key.id,
          organizationId,
        });
        expect(lookupMs).toBeLessThan(100);

        const activeConfig =
          await configs.findActiveByOrganizationId(organizationId);
        expect(activeConfig).toMatchObject({ organizationId, issuer: ISSUER });
        expect(completed).toBe(0);
        expect(ownerReadCompleted).toBe(false);

        const metrics = await getMetrics();
        expect(metrics).toContain(
          'aihub_postgres_pool_total{pool="runtime"} 3',
        );
        expect(metrics).toContain('aihub_postgres_pool_idle{pool="runtime"} 0');
        expect(metrics).toContain(
          'aihub_postgres_pool_waiting{pool="runtime"} 1',
        );
        expect(metrics).toContain(
          'aihub_postgres_pool_total{pool="admission"} 1',
        );
        expect(metrics).toContain(
          'aihub_postgres_pool_idle{pool="admission"} 1',
        );
        expect(metrics).toContain(
          'aihub_postgres_pool_waiting{pool="admission"} 0',
        );
        expect(metrics).not.toMatch(
          /^aihub_postgres_pool_total{pool="control-plane(?:-read)?"}/m,
        );

        await holder.query('ROLLBACK');
        holder.release();
        holder = undefined;
        expect((await blocked).map((outcome) => outcome.status)).toEqual(
          Array.from({ length: GENERAL_CONNECTIONS }, () => 'fulfilled'),
        );
        const [ownerResult] = await ownerOutcome;
        expect(ownerResult).toMatchObject({
          status: 'fulfilled',
          value: { organizationId, issuer: ISSUER },
        });
      } finally {
        if (holder !== undefined) {
          await holder.query('ROLLBACK').catch(() => undefined);
          holder.release();
        }
        await blocked;
        await ownerRead?.catch(() => undefined);
        await clients.close();
        if (organizationId !== undefined) {
          await admin.query('DELETE FROM api_keys WHERE organization_id = $1', [
            organizationId,
          ]);
          await admin.query(
            'DELETE FROM organization_identity_configs WHERE organization_id = $1',
            [organizationId],
          );
          await admin.query('DELETE FROM organizations WHERE id = $1', [
            organizationId,
          ]);
        }
      }
    });
  },
);
