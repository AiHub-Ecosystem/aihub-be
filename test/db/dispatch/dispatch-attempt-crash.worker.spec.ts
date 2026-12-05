import fastifyCookie from '@fastify/cookie';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';

import { AppModule } from '@/app.module';
import { registerMetricsRoute } from '@/common/observability/metrics/metrics.route';
import { generateRequestId } from '@/common/request-context/request-id';
import {
  SHEDDING_LEVEL,
  type SheddingLevelPort,
} from '@/modules/gateway/admission/application/shedding/shedding-level.port';
import { recordTierOutcome } from '@/modules/gateway/admission/presentation/shedding-metrics';
import { registerRequestHooks } from '@/register-request-hooks';

describe('AIHUB crash worker', () => {
  it('runs the full Nest application until its parent kills the process', async () => {
    const app = await NestFactory.create<NestFastifyApplication>(
      AppModule,
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    app.enableShutdownHooks();
    const fastify = app.getHttpAdapter().getInstance();
    registerRequestHooks(fastify, undefined, undefined, {
      level: app.get<SheddingLevelPort>(SHEDDING_LEVEL, { strict: false }),
      record: recordTierOutcome,
    });
    // As in main.ts, so the auth routes can read and clear their cookies.
    await Reflect.apply(fastify.register, fastify, [fastifyCookie]);
    registerMetricsRoute(fastify);
    await app.init();
    await fastify.ready();
    await app.listen(0, '127.0.0.1');

    const address = fastify.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('AIHUB test app did not expose a port');
    }
    expect(address.port).toBeGreaterThan(0);
    process.stdout.write(`AIHUB_TEST_READY:${address.port}\n`);

    await new Promise<void>(() => undefined);
  }, 60_000);
});
