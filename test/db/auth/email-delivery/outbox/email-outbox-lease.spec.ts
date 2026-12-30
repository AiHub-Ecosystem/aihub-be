import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import { listUndeliverableRecipient } from '../../email-receipts/undeliverable-recipient-listing';
import {
  ADDRESS,
  NOW,
  OWNER_A,
  OWNER_B,
  cipher,
  leaseDatabase,
  secrets,
  seedLeaseRequest,
} from '../email-dispatch-lease.fixture';
import {
  allowProviderOutagePermit,
  allowSendRateReservation,
} from '../email-dispatch-permits';

const { pool, client, store, reset, close } = leaseDatabase();
beforeEach(reset);
afterAll(close);

describe('email attempt lease protection (#1348)', () => {
  it('refuses a reservation that waited for a replacement claim to commit', async () => {
    const id = await seedLeaseRequest(pool);
    await store.claim({ owner: OWNER_A, limit: 1, now: NOW, leaseMs: 1_000 });
    const takeover = await pool.connect();
    let pending: ReturnType<typeof store.reserveAttempt> | undefined;
    try {
      await takeover.query('BEGIN');
      const { rows: pids } = await takeover.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      // Hold B's replacement identity uncommitted while A reads the old row.
      await takeover.query(
        'UPDATE email_delivery_requests SET lease_owner = $2, lease_expires_at = $3 WHERE id = $1',
        [id, OWNER_B, new Date(NOW.getTime() + 61_001)],
      );
      const before = await takeover.query(
        'SELECT * FROM email_delivery_requests WHERE id = $1',
        [id],
      );
      pending = store.reserveAttempt({
        id,
        owner: OWNER_A,
        attemptedAt: new Date(NOW.getTime() + 1_001),
        leaseExpiresAt: new Date('2026-12-07T12:00:21.001Z'),
        recipient: ADDRESS,
      });
      const deadline = Date.now() + 5_000;
      let blocked = false;
      while (!blocked && Date.now() < deadline) {
        const result = await pool.query<{ blocked: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock') AS blocked",
          [pids[0]?.pid],
        );
        blocked = result.rows[0]?.blocked === true;
      }
      expect(blocked).toBe(true);
      await takeover.query('COMMIT');
      await expect(pending).rejects.toThrow('not in a queued state');
      expect(
        (
          await pool.query(
            'SELECT * FROM email_delivery_requests WHERE id = $1',
            [id],
          )
        ).rows,
      ).toEqual(before.rows);
    } finally {
      await takeover.query('ROLLBACK');
      takeover.release();
      await pending?.catch(() => undefined);
    }
  });

  it('renews an expired matching owner atomically with its third attempt', async () => {
    const id = await seedLeaseRequest(pool);
    await store.claim({ owner: OWNER_A, limit: 1, now: NOW, leaseMs: 1_000 });
    await pool.query(
      'UPDATE email_delivery_requests SET attempts = 2 WHERE id = $1',
      [id],
    );
    const attemptedAt = new Date(NOW.getTime() + 1_001);

    await store.reserveAttempt({
      id,
      owner: OWNER_A,
      attemptedAt,
      leaseExpiresAt: new Date('2026-12-07T12:00:21.001Z'),
      recipient: ADDRESS,
    });

    expect(
      await client.orm.public.EmailDeliveryRequest.where((f) =>
        f.id.eq(id),
      ).firstOrThrow(),
    ).toMatchObject({
      status: 'queued',
      attempts: 3,
      leaseOwner: OWNER_A,
      leaseExpiresAt: new Date('2026-12-07T12:00:21.001Z'),
    });
    expect(await store.failExhausted({ at: attemptedAt })).toEqual([]);
  });

  it('never shortens an existing expiry and excludes takeover while renewal is live', async () => {
    const id = await seedLeaseRequest(pool);
    const expiry = new Date(NOW.getTime() + 300_000);
    await store.claim({ owner: OWNER_A, limit: 1, now: NOW, leaseMs: 300_000 });
    await expect(
      store.reserveAttempt({
        id,
        owner: OWNER_A,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 20_000),
        recipient: ADDRESS,
      }),
    ).resolves.toEqual({ leaseExpiresAt: expiry, reservationGeneration: 1 });
    // Remove retry backoff as a reason for refusing B: this assertion isolates the live lease.
    await client.orm.public.EmailDeliveryRequest.where({ id }).updateFirst({
      lastAttemptAt: null,
    });
    expect(
      await store.claim({
        owner: OWNER_B,
        limit: 1,
        now: new Date(NOW.getTime() + 20_001),
        leaseMs: 1_000,
      }),
    ).toEqual([]);
    expect(
      await store.claim({
        owner: OWNER_B,
        limit: 1,
        now: expiry,
        leaseMs: 1_000,
      }),
    ).toHaveLength(1);
  });

  it.each(['exhausted', 'terminal', 'listed'] as const)(
    'refuses an expired %s request without changing its row',
    async (state) => {
      const id = await seedLeaseRequest(pool);
      await store.claim({ owner: OWNER_A, limit: 1, now: NOW, leaseMs: 1_000 });
      if (state === 'exhausted')
        await client.orm.public.EmailDeliveryRequest.where({ id }).updateFirst({
          attempts: 3,
        });
      if (state === 'terminal')
        await store.markFailed({
          id,
          owner: OWNER_A,
          failedAt: NOW,
          errorCode: 'timeout',
        });
      if (state === 'listed')
        await listUndeliverableRecipient(pool, ADDRESS, secrets, NOW);
      const before = await client.orm.public.EmailDeliveryRequest.where((f) =>
        f.id.eq(id),
      ).firstOrThrow();
      const reservation = await store
        .reserveAttempt({
          id,
          owner: OWNER_A,
          attemptedAt: new Date(NOW.getTime() + 1_001),
          leaseExpiresAt: new Date(NOW.getTime() + 21_001),
          recipient: ADDRESS,
        })
        .catch((error: unknown) =>
          error instanceof Error ? error.message : error,
        );
      expect(reservation).toEqual(
        state === 'listed'
          ? 'recipient_undeliverable'
          : 'Email delivery request is not in a queued state',
      );
      expect(
        await client.orm.public.EmailDeliveryRequest.where((f) =>
          f.id.eq(id),
        ).firstOrThrow(),
      ).toEqual(before);
    },
  );

  it('keeps an in-flight third attempt through exhausted and stale recovery, then records acceptance after expiry', async () => {
    const id = await seedLeaseRequest(pool);
    await client.orm.public.EmailDeliveryRequest.where({ id }).updateFirst({
      attempts: 2,
      lastAttemptAt: new Date(NOW.getTime() - 600_000),
    });
    let current = NOW.getTime();
    let providerCalls = 0;
    const poller = new EmailDeliveryPoller(
      store,
      {
        check: async () => {
          current += 1_001;
          return 'actionable';
        },
      },
      cipher,
      {
        send: async () => {
          providerCalls += 1;
          current += 1_000;
          const before = await client.orm.public.EmailDeliveryRequest.where(
            (f) => f.id.eq(id),
          ).firstOrThrow();
          expect(before).toMatchObject({
            status: 'queued',
            attempts: 3,
            leaseOwner: OWNER_A,
            leaseExpiresAt: new Date('2026-12-07T12:00:21.001Z'),
            providerMessageId: null,
          });
          expect(before.payloadCiphertext).not.toBeNull();
          expect(await store.failExhausted({ at: new Date(current) })).toEqual(
            [],
          );
          expect(
            await store.settleStale({
              at: new Date(current),
              createdAtOrBefore: NOW,
              kinds: ['verification_email'],
            }),
          ).toEqual([]);
          expect(
            await client.orm.public.EmailDeliveryRequest.where((f) =>
              f.id.eq(id),
            ).firstOrThrow(),
          ).toEqual(before);
          // Acceptance returns after protection expires, before a takeover or recovery acts.
          current = NOW.getTime() + 21_002;
          return {
            status: 200,
            retryAfter: undefined,
            providerMessageId: 'provider-third-attempt',
          };
        },
      },
      allowSendRateReservation,
      allowProviderOutagePermit,
      () => new Date(current),
      { hash: () => 'a'.repeat(64) },
      { owner: OWNER_A, batchSize: 1, leaseMs: 1_000 },
    );
    expect((await poller.runOnce()).providerAccepted).toBe(1);
    expect(providerCalls).toBe(1);
    expect(
      await client.orm.public.EmailDeliveryRequest.where((f) =>
        f.id.eq(id),
      ).firstOrThrow(),
    ).toMatchObject({
      status: 'provider_accepted',
      attempts: 3,
      payloadCiphertext: null,
      providerMessageId: 'provider-third-attempt',
      firstProviderHandoffAt: new Date('2026-12-07T12:00:01.001Z'),
    });
  });

  it('recovers an abandoned renewed third attempt only after expiry and refuses reopening it', async () => {
    const id = await seedLeaseRequest(pool);
    await store.claim({ owner: OWNER_A, limit: 1, now: NOW, leaseMs: 1_000 });
    await client.orm.public.EmailDeliveryRequest.where({ id }).updateFirst({
      attempts: 2,
    });
    const expiry = new Date(NOW.getTime() + 21_001);
    await store.reserveAttempt({
      id,
      owner: OWNER_A,
      attemptedAt: new Date(NOW.getTime() + 1_001),
      leaseExpiresAt: expiry,
      recipient: ADDRESS,
    });
    expect(
      await store.failExhausted({ at: new Date(expiry.getTime() - 1) }),
    ).toEqual([]);
    expect(await store.failExhausted({ at: expiry })).toHaveLength(1);
    const terminal = await client.orm.public.EmailDeliveryRequest.where((f) =>
      f.id.eq(id),
    ).firstOrThrow();
    expect(terminal).toMatchObject({
      status: 'failed',
      lastErrorCode: 'outcome_unknown',
      attempts: 3,
      payloadCiphertext: null,
      leaseOwner: null,
      failureReportedAt: null,
    });
    await expect(
      store.markProviderAccepted({ id, owner: OWNER_A, attemptedAt: expiry }),
    ).rejects.toThrow('not in a queued state');
    expect(
      await store.recordFirstProviderHandoff({
        id,
        owner: OWNER_A,
        handedOffAt: expiry,
        providerMessageId: 'too-late',
      }),
    ).toBe(false);
    expect(
      await client.orm.public.EmailDeliveryRequest.where((f) =>
        f.id.eq(id),
      ).firstOrThrow(),
    ).toEqual(terminal);
    const [report] = await store.claimUnreportedFailures({
      limit: 1,
      now: expiry,
      leaseMs: 1_000,
    });
    expect(report?.id).toBe(id);
  });
});
