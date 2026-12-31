import { Controller, Get, Inject, Logger } from '@nestjs/common';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Pool, type QueryConfig } from 'pg';

import { runBillingStatementCommand } from '@/cli/commands/usage/billing-statement';
import { HealthController } from '@/health/health.controller';
import {
  READINESS_PROBES,
  RUNTIME_TIER_REPORT,
} from '@/health/readiness-probes';
import { ReadinessTerminusModule } from '@/health/readiness-terminus.module';
import { listInternalApiKeyIds } from '@/modules/identity/api-keys/infrastructure/postgres-internal-api-keys';
import { PostgresBillingStatementRepository } from '@/modules/metering/billing/infrastructure/postgres-billing-statement.repository';
import { HttpExceptionFilter } from '@/modules/metering/shared/presentation/http-exception.filter';
import {
  createOperatorPrismaClient,
  createPrismaClient,
} from '@/modules/persistence/infrastructure/prisma-client';
import {
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import { testDatabaseUrl } from '../shared/database';

const POOLER_URL = process.env['AIHUB_PGBOUNCER_TEST_URL']?.trim();

@Controller('__test/utc')
class UtcBusinessController {
  constructor(
    @Inject(RUNTIME_PRISMA_CLIENT) private readonly holder: PrismaClientHolder,
  ) {}

  @Get('business')
  async business(): Promise<readonly { business: number }[]> {
    return await queryRawRows<{ business: number }>(
      this.holder.prisma,
      'SELECT 741 AS business',
      [],
      { business: 'pg/int4@1' },
    );
  }
}

describe.each(POOLER_URL === undefined ? [false] : [false, true])(
  'UTC refusal boundaries (pooled=%s)',
  (pooled) => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each(['mismatch', 'query_failure', 'timeout'] as const)(
      'contains %s, preserves failure contracts, disposes and recovers',
      async (reason) => {
        const warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        const url = pooled ? (POOLER_URL ?? '') : testDatabaseUrl();
        const runtime = createPrismaClient('runtime', url, {
          max: 1,
          transactionPoolerEnabled: pooled,
        });
        const operator = createOperatorPrismaClient(
          'runtime',
          url,
          'aihub_utc_failure_operator',
        );
        let failing = true;
        let businessStatements = 0;
        let connections = 0;
        let removed = 0;
        let expectedRemovals: number | undefined;
        let resolveDisposal: (() => void) | undefined;
        const late: (() => void)[] = [];
        const pools = [runtime.pool, operator.pool];
        for (const pool of pools) {
          if (!(pool instanceof Pool))
            throw new Error('expected the managed pg pool');
          pool.on('remove', () => {
            removed += 1;
            if (removed === expectedRemovals) resolveDisposal?.();
          });
          pool.on('connect', (client) => {
            connections += 1;
            const original = client.query.bind(client);
            jest.spyOn(client, 'query').mockImplementation(function (
              config: string | QueryConfig,
              ...parameters: unknown[]
            ) {
              const text = typeof config === 'string' ? config : config.text;
              if (!text.includes("current_setting('TimeZone')"))
                businessStatements += 1;
              if (failing && text.includes("current_setting('TimeZone')")) {
                if (reason === 'mismatch')
                  return Promise.resolve({ rows: [{ utc: false }] });
                if (reason === 'query_failure')
                  return Promise.reject(
                    new Error('postgres://secret:password@private/query'),
                  );
                return new Promise((resolve) => {
                  late.push(() => resolve({ rows: [{ utc: true }] }));
                });
              }
              return Reflect.apply(original, client, [
                config,
                ...parameters,
              ]) as unknown;
            } as never);
          });
        }
        let app: NestFastifyApplication | undefined;
        try {
          const moduleRef = await Test.createTestingModule({
            imports: [ReadinessTerminusModule],
            controllers: [HealthController, UtcBusinessController],
            providers: [
              { provide: RUNTIME_PRISMA_CLIENT, useValue: runtime },
              {
                provide: READINESS_PROBES,
                useValue: [
                  {
                    name: 'runtime-postgres',
                    check: (timeout: number) =>
                      runtime.checkConnection(timeout),
                  },
                ],
              },
              {
                provide: RUNTIME_TIER_REPORT,
                useValue: {
                  tier: 'production',
                  currentDatabase: (timeout: number) =>
                    runtime.currentDatabase(timeout),
                },
              },
            ],
          }).compile();
          app = moduleRef.createNestApplication<NestFastifyApplication>(
            new FastifyAdapter(),
          );
          app.useGlobalFilters(
            new HttpExceptionFilter({
              finalize: async () => 'landed',
              recordUndeliveredResponse: async () => undefined,
            }),
          );
          await app.init();
          await app.getHttpAdapter().getInstance().ready();
          expect(connections).toBe(0);
          const response = await app.inject({
            method: 'GET',
            url: '/__test/utc/business',
          });
          expect(response.statusCode).toBe(503);
          expect(response.json()).toMatchObject({
            error: { code: 'DATABASE_UNAVAILABLE', retryable: true },
          });
          const readiness = await app.inject({ method: 'GET', url: '/ready' });
          expect(readiness.statusCode).toBe(503);
          expect(readiness.json()).toMatchObject({
            dependencies: { 'runtime-postgres': 'down' },
          });
          const output: string[] = [];
          await expect(
            runBillingStatementCommand({
              databaseUrl: url,
              month: '2026-11',
              repository: new PostgresBillingStatementRepository(
                operator.prisma,
                listInternalApiKeyIds,
              ),
              emit: (line) => output.push(line),
            }),
          ).rejects.toMatchObject({ code: 'BILLING_DATABASE_FAILURE' });
          expect(output.map((line): unknown => JSON.parse(line))).toEqual([
            {
              event: 'billing_statement_failed',
              month: '2026-11',
              error_code: 'BILLING_DATABASE_FAILURE',
            },
          ]);
          expect(businessStatements).toBe(0);
          expectedRemovals = connections;
          await new Promise<void>((resolve) => {
            resolveDisposal = resolve;
            if (removed === expectedRemovals) resolve();
          });
          expect(removed).toBe(connections);
          expect(pools.map((pool) => pool.totalCount)).toEqual([0, 0]);
          expect(warn).toHaveBeenCalledWith({
            event: 'postgres_session_verification_failed',
            pool: 'runtime',
            roles: ['runtime'],
            reason,
          });
          expect(JSON.stringify(warn.mock.calls)).not.toMatch(
            /secret|password|private/,
          );
          failing = false;
          late.forEach((complete) => complete());
          await Promise.resolve();
          expect(
            (
              await app.inject({ method: 'GET', url: '/__test/utc/business' })
            ).json(),
          ).toEqual([{ business: 741 }]);
          expect(
            (await app.inject({ method: 'GET', url: '/ready' })).statusCode,
          ).toBe(200);
          const recoveryOperator = createOperatorPrismaClient(
            'runtime',
            url,
            'aihub_utc_failure_recovery_operator',
          );
          try {
            const recovered = await runBillingStatementCommand({
              databaseUrl: url,
              month: '2026-11',
              repository: new PostgresBillingStatementRepository(
                recoveryOperator.prisma,
                listInternalApiKeyIds,
              ),
              emit: () => undefined,
            });
            expect(recovered.month.label).toBe('2026-11');
          } finally {
            await recoveryOperator.close();
          }
        } finally {
          failing = false;
          late.forEach((complete) => complete());
          await app?.close();
          await runtime.close();
          await operator.close();
        }
      },
    );
  },
);
