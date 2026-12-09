import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { EmailOutboxWalConsumer } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../../shared/database';
import { waitFor } from '../../../shared/wait-for';
import { createPostgresAuthClient } from '../../postgres-auth.client';
import {
  AT,
  PREVIOUS_AT,
  RETRY_AT,
  cleanupAll,
  crashedRefundScenario,
  discoveryHarness,
  makePoller,
  restartConsumerUntilTerminal,
  rowOf,
  secrets,
} from './refund-crash-fixture';

describe('refund restart via real consumer, scheduler and poller', () => {
  it('respects the committed refund retry deadline, then settles it when eligible', async () => {
    const pool = createTestPool();
    const client = createPostgresAuthClient(testDatabaseUrl());
    let consumer: EmailOutboxWalConsumer | undefined;
    let harness: ReturnType<typeof discoveryHarness> | undefined;
    let release: (() => Promise<void>) | undefined;
    let held:
      | Awaited<ReturnType<typeof crashedRefundScenario>>['held']
      | undefined;
    let fixture:
      | Awaited<ReturnType<typeof crashedRefundScenario>>['fixture']
      | undefined;
    try {
      await resetIdentityTables(pool);
      const crashed = await crashedRefundScenario(pool, 'refund', 'confirmed');
      release = () => crashed.release();
      held = crashed.held;
      fixture = crashed.fixture;
      const id = crashed.id;
      const slot = held.slot;
      const store = PostgresEmailDispatchStore.withKeyring(
        client,
        secrets,
        slot,
      );
      let now = new Date(RETRY_AT.getTime() - 1);
      const poller = makePoller({
        client,
        pool,
        store,
        url: fixture.url,
        owner: 'startup-replacement',
        now: () => now,
      });
      harness = discoveryHarness({ store, poller, slot });
      consumer = harness.startConsumer();
      expect(
        await waitFor(
          () =>
            held?.inactive().then((inactive) => !inactive) ??
            Promise.resolve(false),
          5_000,
        ),
      ).toBe(true);
      // The walsender is connected (slot active above), but the consumer
      // exposes no public reconciliation-complete signal, so this bounded
      // window only shows no provider handoff before the retry deadline. It
      // does not prove startup discovery happened.
      // real-timer-ok: bounded observation of startup reconciliation.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'queued',
        attempts: 2,
        last_attempt_at: PREVIOUS_AT,
        lease_owner: null,
        lease_expires_at: RETRY_AT,
        first_provider_handoff_at: AT,
      });
      now = RETRY_AT;
      consumer = await restartConsumerUntilTerminal({
        consumer,
        harness,
        held,
        pool,
        id,
      });
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'provider_accepted',
        attempts: 3,
        last_attempt_at: RETRY_AT,
        first_provider_handoff_at: AT,
        lease_owner: null,
        lease_expires_at: null,
      });
      expect(fixture.calls).toEqual([
        { key: id, outcome: 409 },
        { key: id, outcome: 202 },
      ]);
    } finally {
      await cleanupAll([
        () => consumer?.onApplicationShutdown(),
        () => harness?.scheduler.onApplicationShutdown(),
        () => release?.(),
        () => fixture?.close(),
        () => resetIdentityTables(pool),
        () => client.close(),
        () => pool.end(),
      ]);
    }
  }, 120_000);
});
