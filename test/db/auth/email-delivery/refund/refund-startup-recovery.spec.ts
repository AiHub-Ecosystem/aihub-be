import { ulid } from 'ulid';

import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { EmailOutboxWalConsumer } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';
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
  killWorker,
  makePoller,
  providerFixture,
  rowOf,
  secrets,
  seed,
  startWorker,
  waitForBarrier,
} from './refund-crash-fixture';

describe('refund restart via real consumer startup discovery, scheduler and poller', () => {
  it('rediscovers the committed refund, respects its deadline and discovers it again when eligible', async () => {
    const pool = createTestPool();
    const client = createPostgresAuthClient(testDatabaseUrl());
    const fixture = await providerFixture();
    const slot = `refund_${ulid().toLowerCase()}`;
    let consumer: EmailOutboxWalConsumer | undefined;
    let slotCreated = false;
    let publicationCreated = false;
    let worker: ReturnType<typeof startWorker> | undefined;
    async function waitUntilSlotInactive(): Promise<void> {
      const inactive = await waitFor(async () => {
        const result = await pool.query<{ active: boolean }>(
          'SELECT active FROM pg_replication_slots WHERE slot_name = $1',
          [slot],
        );
        return result.rows[0]?.active === false;
      }, 5_000);
      if (!inactive)
        throw new Error('refund slot stayed active after shutdown');
    }
    try {
      await resetIdentityTables(pool);
      await pool.query('CREATE PUBLICATION aihub_email_delivery');
      publicationCreated = true;
      await pool.query('SELECT pg_create_logical_replication_slot($1, $2)', [
        slot,
        'pgoutput',
      ]);
      slotCreated = true;
      const id = await seed(pool, 2);
      worker = startWorker(id, fixture.url, 'confirmed');
      await waitForBarrier(worker, 'confirmed');
      await killWorker(worker);
      expect(worker.signalCode).toBe('SIGKILL');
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
      const scheduler = new EmailOutboxPollerScheduler({
        poller,
        enabled: false,
      });
      const dispatch = jest.spyOn(scheduler, 'dispatchRequests');
      const discoveries: string[] = [];
      const queuedIds = store.queuedIds.bind(store);
      jest.spyOn(store, 'queuedIds').mockImplementation(async (input) => {
        const ids = await queuedIds(input);
        discoveries.push(...ids);
        return ids;
      });
      const start = (): EmailOutboxWalConsumer => {
        const instance = new EmailOutboxWalConsumer({
          applicationScope: 'production',
          replicationUrl: testDatabaseUrl(),
          store,
          scheduler,
          slotName: slot,
          readConfirmedLsn: () => store.readWalConfirmedLsn(),
        });
        instance.onModuleInit();
        return instance;
      };
      consumer = start();
      expect(
        await waitFor(
          () => dispatch.mock.results.some(({ type }) => type === 'return'),
          10_000,
        ),
      ).toBe(true);
      const firstPass = dispatch.mock.results[0];
      if (firstPass?.type !== 'return')
        throw new Error('startup scheduler did not dispatch');
      await expect(firstPass.value).resolves.toEqual([]);
      expect(discoveries).toContain(id);
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'queued',
        attempts: 2,
        last_attempt_at: PREVIOUS_AT,
        lease_owner: null,
        lease_expires_at: RETRY_AT,
        first_provider_handoff_at: AT,
      });
      expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      await consumer.onApplicationShutdown();
      consumer = undefined;
      await waitUntilSlotInactive();
      discoveries.length = 0;
      now = RETRY_AT;
      consumer = start();
      expect(
        await waitFor(
          async () => (await rowOf(pool, id)).status === 'provider_accepted',
          10_000,
        ),
      ).toBe(true);
      expect(discoveries).toContain(id);
      expect(dispatch).toHaveBeenLastCalledWith([id]);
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
      if (worker !== undefined) await killWorker(worker);
      await consumer?.onApplicationShutdown();
      if (slotCreated) {
        await waitUntilSlotInactive();
        await pool.query('SELECT pg_drop_replication_slot($1)', [slot]);
      }
      if (publicationCreated)
        await pool.query('DROP PUBLICATION aihub_email_delivery');
      await fixture.close();
      await resetIdentityTables(pool);
      await client.close();
      await pool.end();
    }
  }, 120_000);
});
