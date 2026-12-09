import {
  AT,
  LEASE_END,
  PREVIOUS_AT,
  RETRY_AT,
  killWorker,
  leaseDatabase,
  providerFixture,
  rowOf,
  seed,
  startWorker,
  waitForBarrier,
} from './refund-crash-fixture';

describe('durable refund intent recovery after process death', () => {
  const { pool, store, reset, close } = leaseDatabase();
  beforeEach(reset);
  afterAll(close);

  it.each([0, 2])(
    'restores a classified refund with %i previously consumed attempts',
    async (previousAttempts) => {
      const fixture = await providerFixture();
      const id = await seed(pool, previousAttempts);
      const worker = startWorker(id, fixture.url, 'intent_committed');
      try {
        await waitForBarrier(worker, 'intent_committed');
        const interrupted = await rowOf(pool, id);
        expect(interrupted).toMatchObject({
          status: 'queued',
          attempts: previousAttempts + 1,
          last_attempt_at: AT,
          lease_owner: 'refund-crash-worker',
          lease_expires_at: LEASE_END,
        });
        expect(interrupted.refund_intent).toMatchObject({
          owner: 'refund-crash-worker',
          reservationGeneration: 1,
          previousAttempts,
          retryAt: RETRY_AT.toISOString(),
          reason: 'concurrent_idempotency_conflict',
        });
        await killWorker(worker);
        expect(worker.signalCode).toBe('SIGKILL');

        await store.recoverPendingRefunds();
        const recovered = await rowOf(pool, id);
        expect(recovered).toMatchObject({
          status: 'queued',
          attempts: previousAttempts,
          last_attempt_at: previousAttempts === 0 ? null : PREVIOUS_AT,
          lease_owner: null,
          lease_expires_at: RETRY_AT,
        });
        expect(recovered.refund_intent).not.toBeNull();
        expect(await rowOf(pool, id)).toEqual(recovered);
        expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      } finally {
        await killWorker(worker);
        await fixture.close();
      }
    },
    90_000,
  );
});
