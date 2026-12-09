import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import {
  EMAIL_SEND_RATE_RESERVATION_KEY,
  RedisEmailSendRateLimiter,
} from '@/modules/auth/email-delivery/infrastructure/redis-rate-limiter/redis-email-send-rate-limiter';
import {
  createSandboxTestRedis,
  createTestPool,
  resetIdentityTables,
  sandboxTestRedisUrl,
  testDatabaseUrl,
} from '../../../shared/database';
import { createPostgresAuthClient } from '../../postgres-auth.client';
import {
  AT,
  PREVIOUS_AT,
  RETRY_AT,
  makePoller,
  providerFixture,
  rowOf,
  secrets,
  seed,
} from './refund-crash-fixture';

describe('refundable provider calls retain capacity charges', () => {
  it('refunds only the per-request attempt, not the Redis rate slot or PostgreSQL daily charge', async () => {
    const pool = createTestPool();
    const client = createPostgresAuthClient(testDatabaseUrl());
    const redis = createSandboxTestRedis();
    const limiter = new RedisEmailSendRateLimiter(
      sandboxTestRedisUrl(),
      1,
      60_000,
      redis,
    );
    const fixture = await providerFixture();
    try {
      await resetIdentityTables(pool);
      await redis.del(EMAIL_SEND_RATE_RESERVATION_KEY);
      const id = await seed(pool, 2);
      const store = PostgresEmailDispatchStore.withKeyring(client, secrets);
      const poller = makePoller({
        client,
        pool,
        store,
        url: fixture.url,
        owner: 'capacity-test',
        now: () => AT,
        sendRateLimiter: limiter,
      });
      expect((await poller.runOnce()).deferred).toBe(1);
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'queued',
        attempts: 2,
        last_attempt_at: PREVIOUS_AT,
        lease_owner: null,
        lease_expires_at: RETRY_AT,
      });
      const chargedSlot = await redis.get(EMAIL_SEND_RATE_RESERVATION_KEY);
      expect(chargedSlot).toMatch(/^\d+$/);
      expect(await limiter.reserve()).toMatchObject({ reserved: false });
      expect(await redis.get(EMAIL_SEND_RATE_RESERVATION_KEY)).toBe(
        chargedSlot,
      );
      const budget = await pool.query<{ used: number }>(
        'SELECT reserved_sends::int AS used FROM email_daily_send_budgets WHERE id = 1',
      );
      expect(budget.rows).toEqual([{ used: 1 }]);
      expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
    } finally {
      await redis.del(EMAIL_SEND_RATE_RESERVATION_KEY);
      limiter.onModuleDestroy();
      await fixture.close();
      await resetIdentityTables(pool);
      await client.close();
      await pool.end();
    }
  });
});
