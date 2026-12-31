import { createHash } from 'node:crypto';
import { Pool } from 'pg';

import { createPostgresPool } from '@/common/postgres/postgres-pool';
import { listInternalApiKeyIds } from '@/modules/identity/api-keys/infrastructure/postgres-internal-api-keys';
import { parseBillingMonth } from '@/modules/metering/billing/application/billing-statement';
import { PostgresBillingStatementRepository } from '@/modules/metering/billing/infrastructure/postgres-billing-statement.repository';
import {
  type PrismaClient,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import {
  createOperatorPrismaClient,
  createPrismaClient,
  createSharedPrismaClients,
} from '@/modules/persistence/infrastructure/prisma-client';
import { createTestPool, testDatabaseUrl } from '../shared/database';

const ZONES = ['UTC', 'Asia/Ho_Chi_Minh', 'America/New_York'] as const;
const INSTANT = new Date('2026-11-15T12:15:00.000Z');
const NOW = new Date('2026-11-15T13:00:00.000Z');
const POOLER_URL = process.env['AIHUB_PGBOUNCER_TEST_URL']?.trim();

describe.each(POOLER_URL === undefined ? [false] : [false, true])(
  'generated Prisma UTC instants (pooled=%s)',
  (pooled) => {
    let admin: Pool;
    const targetUrl = () => (pooled ? (POOLER_URL ?? '') : testDatabaseUrl());

    beforeAll(() => {
      admin = createTestPool();
    });
    afterAll(async () => {
      await admin.query('ALTER DATABASE aihub_db_lane RESET TimeZone');
      await admin.query(
        'ALTER ROLE CURRENT_USER IN DATABASE aihub_db_lane RESET TimeZone',
      );
      await admin.end();
    });

    it.each(ZONES)(
      'overrides %s defaults and conflicting URL options for every client role',
      async (zone) => {
        await admin.query(
          `ALTER DATABASE aihub_db_lane SET TimeZone TO '${zone}'`,
        );
        await admin.query(
          `ALTER ROLE CURRENT_USER IN DATABASE aihub_db_lane SET TimeZone TO '${zone}'`,
        );
        if (pooled) {
          await admin.query(`SELECT pg_terminate_backend(pid)
            FROM pg_stat_activity WHERE datname = current_database()
              AND pid <> pg_backend_pid()`);
        }
        const unmanaged = new Pool({
          connectionString: testDatabaseUrl(),
          max: 1,
        });
        try {
          expect((await unmanaged.query('SHOW TimeZone')).rows[0]).toEqual({
            TimeZone: zone,
          });
        } finally {
          await unmanaged.end();
        }

        const url = new URL(targetUrl());
        url.searchParams.set(
          'options',
          '-c TimeZone=America/New_York -c DateStyle=ISO,YMD',
        );
        const shared = createSharedPrismaClients({
          databaseUrl: withRole(url, 'runtime'),
          controlPlaneDatabaseUrl: withRole(url, 'write'),
          controlPlaneReadDatabaseUrl: withRole(url, 'read'),
          emailDailyBudgetDatabaseUrl: withRole(url, 'email'),
          databasePoolerEnabled: pooled,
        });
        const operator = createOperatorPrismaClient(
          'runtime',
          url.toString(),
          'aihub_utc_operator',
        );
        const holders = [
          shared.runtime,
          shared.controlPlane,
          shared.controlPlaneRead,
          shared.emailDailyBudget,
          operator,
        ];
        try {
          expect(holders.map((holder) => holder.pool.totalCount)).toEqual([
            0, 0, 0, 0, 0,
          ]);
          for (const [index, holder] of holders.entries()) {
            const id = `org_utc_${pooled}_${zone.replaceAll('/', '_')}_${index}`;
            const keyId = `ak_${id}`;
            const prisma = holder.prisma;
            const [settings] = await queryRawRows<{
              timezone: string;
              datestyle: string;
            }>(
              prisma,
              "\n          SELECT current_setting('TimeZone') AS timezone, current_setting('DateStyle') AS datestyle\n        ",
              [],
              { timezone: 'pg/text@1', datestyle: 'pg/text@1' },
            );
            expect(settings).toEqual({
              timezone: 'UTC',
              datestyle: 'ISO, YMD',
            });
            await prisma.orm.public.Organization.create({
              id,
              name: id,
              createdAt: INSTANT,
            });
            await prisma.orm.public.Organization.createAll([
              { id: `${id}_end`, name: id, createdAt: NOW },
              {
                id: `${id}_before`,
                name: id,
                createdAt: new Date('2026-11-15T12:14:59.999Z'),
              },
            ]);
            await prisma.orm.public.ApiKey.create({
              id: keyId,
              organizationId: id,
              name: keyId,
              keyHash: createHash('sha256').update(keyId).digest(),
              keyPrefix: 'aihub_prod_utc',
              expiresAt: INSTANT,
            });
            const stored = await admin.query<{ epoch: number }>(
              'SELECT (EXTRACT(EPOCH FROM expires_at) * 1000)::float8 AS epoch FROM api_keys WHERE id = $1',
              [keyId],
            );
            expect(stored.rows[0]?.epoch).toBe(1_794_744_900_000);
            expect(
              (
                await prisma.orm.public.ApiKey.where((f) =>
                  f.id.eq(keyId),
                ).firstOrThrow()
              ).expiresAt?.toISOString(),
            ).toBe('2026-11-15T12:15:00.000Z');
            expect(
              await prisma.orm.public.ApiKey.where((f, { fns }) =>
                fns.and(f.id.eq(keyId), f.expiresAt.lt(NOW)),
              )
                .aggregate((aggregate) => ({ count: aggregate.count() }))
                .then(({ count }) => count),
            ).toBe(1);
            expect(
              await prisma.orm.public.Organization.where((f, { fns }) =>
                fns.and(
                  f.name.eq(id),
                  f.createdAt.gte(INSTANT),
                  f.createdAt.lt(NOW),
                ),
              )
                .select('id')
                .all(),
            ).toEqual([{ id }]);
            expect(
              await prisma.orm.public.Organization.where((f) => f.name.eq(id))
                .select('id')
                .orderBy((f) => f.createdAt.asc())
                .all(),
            ).toEqual([{ id: `${id}_before` }, { id }, { id: `${id}_end` }]);
            await prisma.transaction(async (transaction) => {
              const [raw] = await queryRawRows<{
                epoch: number;
                elapsed: boolean;
              }>(
                transaction,
                `SELECT (EXTRACT(EPOCH FROM $1::timestamptz) * 1000)::float8 AS epoch,
                        $1::timestamptz < '2026-11-15T13:00:00Z'::timestamptz AS elapsed`,
                [INSTANT],
                { epoch: 'pg/float8@1', elapsed: 'pg/bool@1' },
              );
              expect(raw).toEqual({ epoch: 1_794_744_900_000, elapsed: true });
              await executeRaw(
                transaction,
                'UPDATE api_keys SET expires_at = $1 WHERE id = $2',
                [INSTANT, keyId],
              );
            });
            expect(
              (
                await admin.query<{ expires_at: Date }>(
                  'SELECT expires_at FROM api_keys WHERE id = $1',
                  [keyId],
                )
              ).rows[0]?.expires_at.toISOString(),
            ).toBe('2026-11-15T12:15:00.000Z');
            if (index === 0) await expectBilling(prisma, admin, id, keyId);
            await prisma.orm.public.ApiKey.where({ id: keyId }).deleteFirst();
            await prisma.orm.public.Organization.where({
              name: id,
            }).deleteAndCount();
          }
        } finally {
          await shared.close();
          await operator.close();
        }
      },
    );

    it('retains inherited startup options for URL and field-based configurations', async () => {
      const previous = process.env['PGOPTIONS'];
      process.env['PGOPTIONS'] =
        `${pooled ? '' : '-c search_path=tenant_schema,public '}-c DateStyle=ISO,YMD -c TimeZone=America/New_York`;
      try {
        for (const mode of ['url', 'empty-url', 'fields', 'empty-fields']) {
          const url = new URL(targetUrl());
          if (mode === 'empty-url') url.searchParams.set('options', '');
          const connection = mode.endsWith('url')
            ? { connectionString: url.toString() }
            : {
                host: url.hostname,
                port: Number(url.port),
                user: decodeURIComponent(url.username),
                password: decodeURIComponent(url.password),
                database: decodeURIComponent(url.pathname.slice(1)),
              };
          const pool = createPostgresPool('integration-test', {
            ...connection,
            ...(mode === 'empty-fields' ? { options: '' } : {}),
            max: 1,
          });
          try {
            const settings = await pool.query<{
              timezone: string;
              datestyle: string;
              search_path: string;
            }>(
              "SELECT current_setting('TimeZone') AS timezone, current_setting('DateStyle') AS datestyle, current_setting('search_path') AS search_path",
            );
            expect(settings.rows).toEqual([
              {
                timezone: 'UTC',
                datestyle: 'ISO, YMD',
                search_path: pooled
                  ? '"$user", public'
                  : 'tenant_schema,public',
              },
            ]);
          } finally {
            await pool.end();
          }
        }
      } finally {
        if (previous === undefined) delete process.env['PGOPTIONS'];
        else process.env['PGOPTIONS'] = previous;
      }
    });

    it('verifies concurrent pool growth and replacement', async () => {
      const holder = createPrismaClient('runtime', targetUrl(), {
        max: 3,
        transactionPoolerEnabled: pooled,
      });
      const pool = holder.pool;
      if (!(pool instanceof Pool))
        throw new Error('expected the shared pg pool');
      try {
        const clients = await Promise.all(
          Array.from({ length: 3 }, () => pool.connect()),
        );
        expect(pool.totalCount).toBe(3);
        const readings = await Promise.all(
          clients.map((client) =>
            client.query<{ timezone: string; pid: number }>(
              "SELECT current_setting('TimeZone') AS timezone, pg_backend_pid() AS pid",
            ),
          ),
        );
        expect(readings.map((result) => result.rows[0]?.timezone)).toEqual([
          'UTC',
          'UTC',
          'UTC',
        ]);
        clients.forEach((client) => client.release(true));
        expect(pool.totalCount).toBe(0);
        expect(
          await queryRawRows<{ timezone: string }>(
            holder.prisma,
            "SELECT current_setting('TimeZone') AS timezone",
            [],
            { timezone: 'pg/text@1' },
          ),
        ).toEqual([{ timezone: 'UTC' }]);
        expect(pool.totalCount).toBe(1);
      } finally {
        await holder.close();
      }
    });
  },
);

function withRole(url: URL, role: string): string {
  const copy = new URL(url);
  copy.searchParams.set('application_name', `aihub_utc_${role}`);
  return copy.toString();
}

async function expectBilling(
  prisma: PrismaClient,
  admin: Pool,
  organizationId: string,
  apiKeyId: string,
): Promise<void> {
  const month = parseBillingMonth('2026-11');
  expect(month.from.toISOString()).toBe('2026-11-01T00:00:00.000Z');
  expect(month.to.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  const repository = new PostgresBillingStatementRepository(
    prisma,
    listInternalApiKeyIds,
  );
  const fixtures = [
    [
      ['A', '2026-10-31T20:00:00Z', false],
      ['B', '2026-11-15T12:00:00Z', true],
      ['C', '2026-11-30T20:00:00Z', true],
      ['D', '2026-11-30T21:00:00Z', true],
    ],
    [
      ['before', '2026-10-31T23:59:59.999Z', false],
      ['start', '2026-11-01T00:00:00Z', true],
      ['last', '2026-11-30T23:59:59.999Z', true],
      ['end', '2026-12-01T00:00:00Z', false],
      ['first-hour', '2026-11-01T05:30:00Z', true],
      ['second-hour', '2026-11-01T06:30:00Z', true],
      ['before-dst', '2026-11-01T05:59:59.999Z', true],
      ['after-dst', '2026-11-01T06:00:00Z', true],
    ],
  ] as const;
  try {
    for (const fixture of fixtures) {
      for (const [requestId, instant] of fixture) {
        await admin.query(
          `INSERT INTO usage_records
          (request_id, organization_id, api_key_id, service, operation, environment, outcome,
           http_status, billable_requests, metering_status, total_ms, created_at)
          VALUES ($1,$2,$3,'writing','writing.task2.grade','production','success',200,1,'not_applicable',10,$4::timestamptz)`,
          [`${organizationId}_${requestId}`, organizationId, apiKeyId, instant],
        );
      }
      const snapshot = await repository.snapshot(month, organizationId);
      expect(snapshot.usage[0]?.billableResponses).toBe(
        fixture.filter((row) => row[2]).length,
      );
      const membership: string[] = [];
      for (const [requestId, instant, included] of fixture) {
        const id = `${organizationId}_${requestId}`;
        const [read] = await queryRawRows<{ instant: Date }>(
          prisma,
          'SELECT created_at AS instant FROM usage_records WHERE request_id = $1',
          [id],
          { instant: 'pg/timestamptz-date@1' },
        );
        expect(read?.instant.toISOString()).toBe(
          new Date(instant).toISOString(),
        );
        await admin.query(
          'UPDATE usage_records SET billable_requests = CASE WHEN request_id = $1 THEN 1 ELSE 0 END WHERE organization_id = $2',
          [id, organizationId],
        );
        const isolated = await repository.snapshot(month, organizationId);
        const billed = isolated.usage.reduce(
          (sum, row) => sum + row.billableResponses,
          0,
        );
        expect(billed).toBe(included ? 1 : 0);
        if (billed === 1) membership.push(requestId);
      }
      expect(membership).toEqual(
        fixture.filter((row) => row[2]).map((row) => row[0]),
      );
      await admin.query(
        'DELETE FROM usage_records WHERE organization_id = $1',
        [organizationId],
      );
    }
  } finally {
    await admin.query('DELETE FROM usage_records WHERE organization_id = $1', [
      organizationId,
    ]);
  }
}
