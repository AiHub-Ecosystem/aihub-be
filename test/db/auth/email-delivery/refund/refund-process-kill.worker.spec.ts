import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { RedisEmailSendRateLimiter } from '@/modules/auth/email-delivery/infrastructure/redis-rate-limiter/redis-email-send-rate-limiter';
import {
  createSandboxTestRedis,
  createTestPool,
  testDatabaseUrl,
} from '../../../shared/database';
import { createPostgresAuthClient } from '../../postgres-auth.client';
import { allowProviderOutagePermit } from '../email-dispatch-permits';
import {
  AT,
  createCapacityLimiter,
  makePoller,
  secrets,
  whenRedisReady,
} from './refund-crash-fixture';

async function barrier(boundary: string): Promise<never> {
  process.stdout.write(`REFUND_BARRIER:${boundary}\n`);
  return new Promise<never>(() => undefined);
}

describe('refund crash worker', () => {
  it('runs production dispatch until the parent-owned interruption barrier', async () => {
    const id = process.env['REFUND_REQUEST_ID'];
    const url = process.env['REFUND_FIXTURE_URL'];
    const boundary = process.env['REFUND_BOUNDARY'];
    if (id === undefined || url === undefined || boundary === undefined)
      throw new Error('refund worker inputs missing');
    const client = createPostgresAuthClient(testDatabaseUrl());
    const pool = createTestPool();
    const store = PostgresEmailDispatchStore.withKeyring(client, secrets);
    const release = store.releaseUnspentAttempt.bind(store);
    let releaseAttempted = false;
    if (boundary === 'response_received') {
      store.recordFirstProviderHandoff = async () => barrier(boundary);
    }
    const circuit = {
      ...allowProviderOutagePermit,
      recordProviderReachable: async () => {
        if (boundary === 'circuit_pending') await barrier(boundary);
      },
      recordProviderFailure: async (retryAfterMs: number) => {
        return Math.max(5_000, retryAfterMs);
      },
    };
    store.releaseUnspentAttempt = async (input) => {
      releaseAttempted = true;
      if (boundary === 'intent_committed') {
        await client.orm.public.EmailDeliveryRequest.where((f, { fns }) =>
          fns.and(
            f.id.eq(input.id),
            f.status.eq('queued'),
            f.leaseOwner.eq(input.owner),
            f.attempts.eq(input.previousAttempts + 1),
            f.reservationGeneration.eq(input.reservationGeneration ?? 0),
          ),
        ).updateAndCount({
          refundIntent: {
            owner: input.owner,
            reservationGeneration: input.reservationGeneration ?? 0,
            previousAttempts: input.previousAttempts,
            previousAttemptAt: input.previousAttemptAt?.toISOString() ?? null,
            retryAt: input.retryAt.toISOString(),
            reason: input.reason ?? 'unknown',
          },
        });
        await barrier(boundary);
      }
      if (boundary === 'release_failed')
        throw new Error('fixture failure before release commit');
      await release(input);
      if (boundary === 'commit_unacknowledged') await barrier(boundary);
    };
    let limiter: RedisEmailSendRateLimiter | undefined;
    if (process.env['REFUND_CAPACITY_LIMITER'] === '1') {
      const redis = createSandboxTestRedis();
      await whenRedisReady(redis);
      limiter = createCapacityLimiter(redis);
    }
    const poller = makePoller({
      client,
      pool,
      store,
      url,
      owner: 'refund-crash-worker',
      now: () => AT,
      circuit,
      ...(limiter === undefined ? {} : { sendRateLimiter: limiter }),
    });
    const result = await poller.runOnce({ requestIds: [id] });
    expect(releaseAttempted).toBe(true);
    expect(result.deferred).toBe(boundary === 'confirmed' ? 1 : 0);
    await barrier(boundary);
  }, 60_000);
});
