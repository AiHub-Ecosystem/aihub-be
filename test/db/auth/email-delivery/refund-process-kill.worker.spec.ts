import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres-email-dispatch-store';
import { recordRefundIntent } from '@/modules/auth/email-delivery/infrastructure/outbox-store/refund-intent';
import { createTestPool, testDatabaseUrl } from '../../shared/database';
import { createPostgresAuthClient } from '../postgres-auth.client';
import { allowProviderOutagePermit } from './email-dispatch-permits';
import { AT, makePoller, secrets } from './refund-crash-fixture';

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
        const current = await pool.query<{
          attempts: number;
          last_attempt_at: Date;
        }>(
          `SELECT attempts, last_attempt_at
           FROM email_delivery_requests WHERE id = $1`,
          [input.id],
        );
        const reservation = current.rows[0];
        if (reservation === undefined)
          throw new Error('refund worker reservation missing');
        await recordRefundIntent(client, {
          id: input.id,
          owner: input.owner,
          attemptedAt: reservation.last_attempt_at.toISOString(),
          previousAttempts: input.previousAttempts,
          previousAttemptAt: input.previousAttemptAt?.toISOString() ?? null,
          retryAt: input.retryAt.toISOString(),
        });
        await barrier(boundary);
      }
      if (boundary === 'release_failed')
        throw new Error('fixture failure before release commit');
      await release(input);
      if (boundary === 'commit_unacknowledged') await barrier(boundary);
    };
    const poller = makePoller({
      client,
      pool,
      store,
      url,
      owner: 'refund-crash-worker',
      now: () => AT,
      circuit,
    });
    const result = await poller.runOnce({ requestIds: [id] });
    expect(releaseAttempted).toBe(true);
    expect(result.deferred).toBe(boundary === 'confirmed' ? 1 : 0);
    await barrier(boundary);
  }, 60_000);
});
