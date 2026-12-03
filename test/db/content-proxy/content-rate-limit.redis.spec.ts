import { randomUUID } from 'node:crypto';

import {
  CONTENT_RATE_LIMIT,
  CONTENT_RATE_LIMIT_WINDOW_MS,
} from '@/modules/content-proxy/application/content-rate-limit';
import { RedisContentRateLimiter } from '@/modules/content-proxy/infrastructure/redis-content-rate-limiter';
import { sandboxTestRedisUrl } from '../shared/database';

it('counts the first request in a Redis window shared by two limiter instances', async () => {
  const redisUrl = sandboxTestRedisUrl();
  const first = new RedisContentRateLimiter(redisUrl);
  const second = new RedisContentRateLimiter(redisUrl);
  try {
    const organizationId = randomUUID();

    for (let request = 0; request < CONTENT_RATE_LIMIT; request += 1) {
      const limiter = request % 2 === 0 ? first : second;
      expect(await limiter.consume(organizationId)).toEqual({ allowed: true });
    }

    const refused = await second.consume(organizationId);
    expect(refused.allowed).toBe(false);
    const retryAfterMs = refused.allowed ? 0 : refused.retryAfterMs;
    expect(retryAfterMs).toBeGreaterThan(0);
    expect(retryAfterMs).toBeLessThanOrEqual(CONTENT_RATE_LIMIT_WINDOW_MS);
    await expect(second.consume(randomUUID())).resolves.toEqual({
      allowed: true,
    });
  } finally {
    await Promise.all([first.onModuleDestroy(), second.onModuleDestroy()]);
  }
});
