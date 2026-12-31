import { createInterface } from 'node:readline';

import { RedisGradedAdmission } from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import { RedisRateLimiter } from '@/modules/gateway/admission/infrastructure/redis-rate-limiter';
import { ORGANIZATION_RETRY_BUDGET_POLICY } from '@/modules/gateway/graded-request/application/retry-budget-policy';
import { createRedisGatewayClient } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import { sandboxTestRedisUrl } from '../shared/database';

describe('rate clock worker', () => {
  it('serves real adapter decisions until the parent stops it', async () => {
    const client = createRedisGatewayClient(sandboxTestRedisUrl());
    if (client === undefined) throw new Error('Redis client is required');
    await client.waitUntilReady(AbortSignal.timeout(10_000));
    const ordinary = new RedisRateLimiter('', client);
    const graded = new RedisGradedAdmission(client);
    const lines = createInterface({ input: process.stdin });
    expect(await client.ping()).toBe('PONG');
    process.stdout.write('RATE_READY\n');
    for await (const line of lines) {
      const command: unknown = JSON.parse(line);
      if (!Array.isArray(command)) throw new Error('Invalid worker command');
      const fields: readonly unknown[] = command;
      const [organizationId, apiKeyId, path, clock] = fields;
      if (
        typeof organizationId !== 'string' ||
        typeof apiKeyId !== 'string' ||
        typeof clock !== 'number' ||
        (path !== 'ordinary' && path !== 'graded')
      ) {
        throw new Error('Invalid worker command');
      }
      Date.now = () => clock;
      try {
        const decision =
          path === 'ordinary'
            ? await ordinary.consume({
                organizationId,
                apiKeyId,
                rateLimitRpm: 4,
              })
            : await graded.consume({
                apiKeyId,
                rateLimitRpm: 4,
                organizationId,
                requestId: 'req_clock',
                operation: 'writing.task1.grade',
                environment: 'production',
                monthlyRequestQuota: null,
                hardStopOnQuota: false,
                retryBudgetPolicy: ORGANIZATION_RETRY_BUDGET_POLICY,
              });
        process.stdout.write(`RATE_RESULT:${JSON.stringify(decision)}\n`);
      } catch (error) {
        process.stdout.write(`RATE_RESULT:${JSON.stringify(error)}\n`);
      }
    }
    await client.quit();
  }, 120_000);
});
