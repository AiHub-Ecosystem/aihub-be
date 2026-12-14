import { Test } from '@nestjs/testing';

import { AppModule } from './app.module';
import { DownstreamHttpClient } from './modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from './modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { RedisGatewayClientLifecycle } from './modules/gateway/shared/infrastructure/redis-gateway.client';
import { RedisQuotaCounter } from './modules/metering/quota/infrastructure/redis-quota-counter';
import { RUNTIME_CONNECTION_CONFIGURATION } from './modules/secrets/application/runtime-connection-configuration.port';
import { BullmqSpeakingGradingJobConsumer } from './modules/speaking/grading-jobs/infrastructure/queue/bullmq-speaking-grading-job.consumer';

/**
 * ADR-0262: a BullMQ job can hold a downstream call past the HTTP drain, so
 * every resource it uses must close in `onApplicationShutdown`, after the
 * worker that holds the job. Nest runs that phase importers-first, and
 * Speaking imports Gateway and Metering. Only the order relative to the
 * worker is asserted: the order among Gateway's own providers follows Nest's
 * dependency levels and is not the contract.
 */
describe('shutdown order of job-owned resources (ADR-0262)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('closes the grading worker before the breakers, HTTP pools, quota counter, and gateway Redis', async () => {
    const closed: string[] = [];
    jest
      .spyOn(DownstreamCircuitBreakers.prototype, 'onApplicationShutdown')
      .mockImplementation(() => {
        closed.push('breakers');
      });
    jest
      .spyOn(DownstreamHttpClient.prototype, 'onApplicationShutdown')
      .mockImplementation(async () => {
        closed.push('http');
      });
    jest
      .spyOn(RedisQuotaCounter.prototype, 'onApplicationShutdown')
      .mockImplementation(async () => {
        closed.push('quota');
      });
    jest
      .spyOn(RedisGatewayClientLifecycle.prototype, 'onApplicationShutdown')
      .mockImplementation(async () => {
        closed.push('gateway-redis');
      });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(RUNTIME_CONNECTION_CONFIGURATION)
      .useValue({
        databaseScope: 'production',
        databaseUrl: undefined,
        controlPlaneDatabaseUrl: undefined,
        controlPlaneReadDatabaseUrl: undefined,
        emailDailyBudgetDatabaseUrl: undefined,
        redisUrl: undefined,
        sandboxAssertionPrivateKey: undefined,
        sandboxAssertionKeyId: undefined,
      })
      .overrideProvider(BullmqSpeakingGradingJobConsumer)
      .useValue({
        onApplicationShutdown: async () => {
          closed.push('worker');
        },
      })
      .compile();

    await moduleRef.close();

    expect(closed).toEqual(
      expect.arrayContaining([
        'worker',
        'gateway-redis',
        'quota',
        'http',
        'breakers',
      ]),
    );
    const workerClosedAt = closed.indexOf('worker');
    for (const name of ['gateway-redis', 'quota', 'http', 'breakers']) {
      expect(closed.indexOf(name)).toBeGreaterThan(workerClosedAt);
    }
  }, 30_000);
});
