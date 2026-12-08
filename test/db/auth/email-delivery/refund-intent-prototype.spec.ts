import {
  type RefundIntent,
  applyRefundIntent,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/refund-intent';
import {
  AT,
  LEASE_END,
  PREVIOUS_AT,
  RETRY_AT,
  killWorker,
  leaseDatabase,
  makePoller,
  providerFixture,
  rowOf,
  seed,
  startWorker,
  waitForBarrier,
} from './refund-crash-fixture';

describe('durable refund intent prototype (#2351)', () => {
  const { pool, client, store, reset, close } = leaseDatabase();
  beforeEach(reset);
  afterAll(close);

  it.each([0, 2])(
    'recovers an intent left by a killed worker with %i previous attempts',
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
          id,
          owner: 'refund-crash-worker',
          previousAttempts,
          retryAt: RETRY_AT.toISOString(),
        });
        await killWorker(worker);
        expect(worker.signalCode).toBe('SIGKILL');
        expect(await rowOf(pool, id)).toEqual(interrupted);

        const intent = interrupted.refund_intent as RefundIntent;
        await applyRefundIntent(client, intent);
        expect(await rowOf(pool, id)).toMatchObject({
          status: 'queued',
          attempts: previousAttempts,
          last_attempt_at: previousAttempts === 0 ? null : PREVIOUS_AT,
          lease_owner: null,
          lease_expires_at: RETRY_AT,
          refund_intent: null,
        });
        const settled = await rowOf(pool, id);
        expect(await applyRefundIntent(client, intent)).toBe(false);
        expect(await rowOf(pool, id)).toEqual(settled);
        expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      } finally {
        await killWorker(worker);
        await fixture.close();
      }
    },
    90_000,
  );

  it('shows the baseline loses the third refund without an intent', async () => {
    const fixture = await providerFixture();
    const id = await seed(pool, 2);
    const worker = startWorker(id, fixture.url, 'release_failed');
    try {
      await waitForBarrier(worker, 'release_failed');
      await killWorker(worker);
      const failures: {
        readonly id: string;
        readonly kind: string;
        readonly errorCode: string;
      }[] = [];
      const replacement = makePoller({
        client,
        pool,
        store,
        url: fixture.url,
        owner: 'replacement',
        now: () => LEASE_END,
        onTerminalFailure: (failure) =>
          failures.push({
            id: failure.id,
            kind: 'account_closure_confirmation_email',
            errorCode: failure.errorCode,
          }),
      });
      expect(await replacement.runOnce({ requestIds: [id] })).toMatchObject({
        claimed: 0,
        failed: 1,
        providerAccepted: 0,
      });
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'failed',
        attempts: 3,
        last_error_code: 'outcome_unknown',
        payload_present: false,
        refund_intent: null,
      });
      expect(failures).toEqual([
        {
          id,
          kind: 'account_closure_confirmation_email',
          errorCode: 'outcome_unknown',
        },
      ]);
      expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
    } finally {
      await killWorker(worker);
      await fixture.close();
    }
  }, 90_000);

  it('refuses an intent after a new owner reserves the row', async () => {
    const fixture = await providerFixture();
    const id = await seed(pool, 0);
    const worker = startWorker(id, fixture.url, 'intent_committed');
    try {
      await waitForBarrier(worker, 'intent_committed');
      const interrupted = await rowOf(pool, id);
      await killWorker(worker);
      await pool.query(
        `UPDATE email_delivery_requests
         SET lease_owner = 'new-owner', lease_expires_at = $2
         WHERE id = $1`,
        [id, new Date(AT.getTime() + 600_000)],
      );
      expect(
        await applyRefundIntent(
          client,
          interrupted.refund_intent as RefundIntent,
        ),
      ).toBe(false);
      expect(await rowOf(pool, id)).toMatchObject({
        attempts: 1,
        lease_owner: 'new-owner',
      });
    } finally {
      await killWorker(worker);
      await fixture.close();
    }
  }, 90_000);

  it('does not refund twice when recovery repeats', async () => {
    const fixture = await providerFixture();
    const id = await seed(pool, 2);
    const worker = startWorker(id, fixture.url, 'intent_committed');
    try {
      await waitForBarrier(worker, 'intent_committed');
      const intent = (await rowOf(pool, id)).refund_intent as RefundIntent;
      await killWorker(worker);
      expect(await applyRefundIntent(client, intent)).toBe(true);
      const once = await rowOf(pool, id);
      expect(await applyRefundIntent(client, intent)).toBe(false);
      expect(await rowOf(pool, id)).toEqual(once);
    } finally {
      await killWorker(worker);
      await fixture.close();
    }
  }, 90_000);
});
