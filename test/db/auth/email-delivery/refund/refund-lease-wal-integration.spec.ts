import type { Pool } from 'pg';

import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { EmailOutboxWalConsumer } from '@/modules/auth/email-delivery/infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import { EmailOutboxPollerScheduler } from '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler';
import { RedisEmailSendRateLimiter } from '@/modules/auth/email-delivery/infrastructure/redis-rate-limiter/redis-email-send-rate-limiter';
import {
  createTestPool,
  resetIdentityTables,
  sandboxTestRedisUrl,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../../shared/database';
import { waitFor } from '../../../shared/wait-for';
import { createPostgresAuthClient } from '../../postgres-auth.client';
import {
  AT,
  DEFAULT_BATCH_LEASE_MS,
  HANDOFF_MINIMUM_MS,
  type HeldRow,
  INSUFFICIENT_DEFER_MS,
  LEASE_END,
  PREVIOUS_AT,
  RENEWAL_FLOOR_MS,
  RETRY_AT,
  capacityCharges,
  cleanupAll,
  crashedRefundScenario,
  discoveryHarness,
  emitDelivery,
  heldPublicationSlot,
  heldSlot,
  holdRow,
  makePoller,
  providerFixture,
  recordingPoller,
  releaseSlot,
  restartConsumerUntilTerminal,
  rowOf,
  secrets,
  seed,
} from './refund-crash-fixture';

const OWNER_A = 'refund-lease-wal-owner-a';
const OWNER_B = 'refund-lease-wal-owner-b';

interface FullRow {
  readonly id: string;
  readonly status: string;
  readonly attempts: number;
  readonly last_attempt_at: Date | null;
  readonly last_error_code: string | null;
  readonly lease_owner: string | null;
  readonly lease_expires_at: Date | null;
  readonly first_provider_handoff_at: Date | null;
  readonly provider_message_id: string | null;
  readonly payload_present: boolean;
  readonly completed_at: Date | null;
}

async function fullRow(pool: Pool, id: string): Promise<FullRow> {
  const result = await pool.query<FullRow>(
    `SELECT id, status, attempts, last_attempt_at, last_error_code,
      lease_owner, lease_expires_at, first_provider_handoff_at,
      provider_message_id, payload_ciphertext IS NOT NULL AS payload_present,
      completed_at
     FROM email_delivery_requests WHERE id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('delivery row is missing');
  return row;
}

/** Settles a seeded row terminally without any provider handoff. */
async function storeDirectTerminal(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `UPDATE email_delivery_requests
     SET status = 'provider_accepted', payload_ciphertext = NULL,
         completed_at = $2, lease_owner = NULL, lease_expires_at = NULL
     WHERE id = $1`,
    [id, AT],
  );
}

async function confirmedLsn(pool: Pool, slot: string): Promise<string> {
  const result = await pool.query<{ lsn: string | null }>(
    'SELECT confirmed_flush_lsn::text AS lsn FROM pg_replication_slots WHERE slot_name = $1',
    [slot],
  );
  const lsn = result.rows[0]?.lsn;
  if (lsn === null || lsn === undefined) throw new Error('slot has no LSN');
  return lsn;
}

async function lsnAfter(
  pool: Pool,
  slot: string,
  lsn: string,
): Promise<boolean> {
  const head = await pool.query<{ after: boolean }>(
    'SELECT confirmed_flush_lsn > $2::pg_lsn AS after FROM pg_replication_slots WHERE slot_name = $1',
    [slot, lsn],
  );
  return head.rows[0]?.after === true;
}

/** Waits for the slot to acknowledge past a previously confirmed position. */
async function awaitFlushAdvance(
  pool: Pool,
  slot: string,
  boundary: string,
): Promise<void> {
  expect(await waitFor(() => lsnAfter(pool, slot, boundary), 10_000)).toBe(
    true,
  );
}

/**
 * Integration evidence for #2352 against current production entry points.
 *
 * #1348 (lease renewal and stale-claim fencing) is merged (PR #2335):
 * reservation renews the lease under a 20-second floor (#1348), the handoff check
 * requires 15 seconds of remaining protection, and an insufficiently
 * protected reservation is refunded with a 60-second deferral. The
 * takeover-first case contends on one row lock; the renewal-first case is
 * sequential and shows a later claim excluded by the durable renewed lease,
 * with an otherwise eligible control row. Scenarios that refund observe
 * durable row state, the provider idempotency key, and the real Redis
 * rate slot plus PostgreSQL daily-budget charge; the fencing and replay
 * scenarios observe durable row state and boundary outputs.
 *
 * #2220 (WAL admission recovery after a reconciliation read failure and
 * connection-owned checkpoint rebuild) merged upstream (PR #2350,
 * 2026-12-07) but is absent from this suite's pinned baseline
 * (994c16ead).
 * The partial-admission reconnect acceptance case is therefore recorded
 * below as a titled blocked case that asserts only the current-source
 * floor (terminal-state preservation across restart); it does not claim the #2220
 * checkpoint-rebuild guarantee.
 */
describe('refund recovery with lease fencing and WAL admission (#2352)', () => {
  const pool = createTestPool();
  const client = createPostgresAuthClient(testDatabaseUrl());

  async function seedClaimed(
    attempts: number,
    leaseExpiresAt: Date,
    owner: string,
  ): Promise<string> {
    const id = await seed(pool, attempts);
    await pool.query(
      'UPDATE email_delivery_requests SET lease_owner = $2, lease_expires_at = $3 WHERE id = $1',
      [id, owner, leaseExpiresAt],
    );
    return id;
  }

  /**
   * The publication, slot and consumer wiring the replay scenarios share,
   * plus the provider keys the recording poller observed.
   */
  async function replayFixture(prefix: string, owner: string) {
    const setup = await heldPublicationSlot(pool, prefix);
    const sent: string[] = [];
    const store = PostgresEmailDispatchStore.withKeyring(
      client,
      secrets,
      setup.held.slot,
    );
    const poller = recordingPoller({
      client,
      store,
      owner,
      now: () => new Date(),
      sent,
    });
    return {
      setup,
      held: setup.held,
      harness: discoveryHarness({ store, poller, slot: setup.held.slot }),
      sent,
    };
  }

  it('attempts independent cleanup after failures and reports the first failure', async () => {
    const firstFailure = new Error('first cleanup failed');
    let closed = false;
    await expect(
      cleanupAll([
        () => Promise.reject(firstFailure),
        () => Promise.reject(new Error('later cleanup failed')),
        () => {
          closed = true;
        },
      ]),
    ).rejects.toBe(firstFailure);
    expect(closed).toBe(true);
  });

  it('refuses to drop a replication slot that stays active after the release deadline', async () => {
    jest.useFakeTimers();
    let dropped = false;
    try {
      const released = releaseSlot({
        slot: 'still_active',
        inactive: async () => false,
        drop: async () => {
          dropped = true;
        },
      }).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(await released).toEqual(
        new Error('Replication slot still_active stayed active after 5000ms'),
      );
      expect(dropped).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('takeover commits first: the stale owner spends no attempt, and its delayed refund and settlement cannot touch the replacement reservation', async () => {
    await resetIdentityTables(pool);
    const charges = await capacityCharges(pool);
    let held: HeldRow | undefined;
    try {
      const leaseEnd = LEASE_END;
      const id = await seedClaimed(2, leaseEnd, OWNER_A);
      const before = await fullRow(pool, id);
      held = await holdRow(pool, id);
      const storeA = PostgresEmailDispatchStore.withKeyring(client, secrets);
      const staleReserve = storeA.reserveAttempt({
        id,
        attemptedAt: AT,
        leaseExpiresAt: LEASE_END,
        owner: OWNER_A,
        recipient: 'closed@example.test',
      });
      await waitForBlockedBy(pool, held.holderPid);
      await held.takeover(OWNER_B, LEASE_END);
      await held.release();
      await expect(staleReserve).rejects.toThrow(
        'Email delivery request is not in a queued state',
      );
      // B's own reservation: the generation A's delayed refund must not touch.
      const replacement = await PostgresEmailDispatchStore.withKeyring(
        client,
        secrets,
      ).reserveAttempt({
        id,
        attemptedAt: AT,
        leaseExpiresAt: LEASE_END,
        owner: OWNER_B,
        recipient: 'closed@example.test',
      });
      expect(replacement).toMatchObject({
        leaseExpiresAt: LEASE_END,
      });
      const reservedRow = await fullRow(pool, id);
      expect(reservedRow).toMatchObject({
        attempts: before.attempts + 1,
        lease_owner: OWNER_B,
        lease_expires_at: LEASE_END,
      });
      // A's delayed refund (previousAttempts = the pre-takeover count) and
      // settlement are fenced: releaseUnspentAttempt reconciles lost
      // ownership as a successful no-op, settlement throws.
      await storeA.releaseUnspentAttempt({
        id,
        owner: OWNER_A,
        previousAttempts: before.attempts,
        previousAttemptAt: before.last_attempt_at,
        retryAt: RETRY_AT,
      });
      await expect(
        storeA.markProviderAccepted({
          id,
          attemptedAt: AT,
          owner: OWNER_A,
          providerMessageId: 'stale-message',
        }),
      ).rejects.toThrow('Email delivery request is not in a queued state');
      const after = await fullRow(pool, id);
      expect(after).toMatchObject({
        status: 'queued',
        lease_owner: OWNER_B,
        first_provider_handoff_at: before.first_provider_handoff_at,
        provider_message_id: before.provider_message_id,
        payload_present: true,
      });
      expect(after.attempts).toBe(reservedRow.attempts);
      expect(after.last_attempt_at?.getTime()).toBe(
        reservedRow.last_attempt_at?.getTime(),
      );
      expect(after.lease_expires_at?.getTime()).toBe(
        reservedRow.lease_expires_at?.getTime(),
      );
    } finally {
      await cleanupAll([
        () => held?.release(),
        () => charges.cleanup(),
        () => resetIdentityTables(pool),
      ]);
    }
  }, 30_000);

  it('renewal commits first: renewed lease excludes takeover of an otherwise eligible row, the matching owner settles a late known outcome after expiry, and terminal rows refuse overwrites', async () => {
    await resetIdentityTables(pool);
    const store = PostgresEmailDispatchStore.withKeyring(client, secrets);
    // Expired lease, no takeover: the poller's own renewal calculation
    // (batch of one -> leaseMs below the floor) must produce the
    // 20-second floor durably through the real reservation path.
    const expiredLeaseEnd = new Date(AT.getTime() - 1_000);
    const renewedId = await seedClaimed(2, expiredLeaseEnd, OWNER_A);
    const sent: string[] = [];
    let respond: (() => void) | undefined;
    const responseBarrier = new Promise<void>((resolve) => {
      respond = resolve;
    });
    const poller = recordingPoller({
      client,
      store,
      owner: OWNER_A,
      now: () => AT,
      sent,
      batchSize: 1,
      responseBarrier,
    });
    const running = poller.runOnce({ requestIds: [renewedId] });
    try {
      expect(await waitFor(() => sent.includes(renewedId), 5_000)).toBe(true);
      expect(await fullRow(pool, renewedId)).toMatchObject({
        status: 'queued',
        attempts: 3,
        lease_owner: OWNER_A,
        lease_expires_at: new Date(AT.getTime() + RENEWAL_FLOOR_MS),
      });
    } finally {
      respond?.();
      await running;
    }
    expect(sent).toEqual([renewedId]);
    expect(await fullRow(pool, renewedId)).toMatchObject({
      attempts: 3,
      status: 'provider_accepted',
      lease_owner: null,
    });
    // A later existing expiry is never shortened by a reservation.
    const laterId = await seedClaimed(1, LEASE_END, OWNER_A);
    const laterReservation = await store.reserveAttempt({
      id: laterId,
      attemptedAt: AT,
      leaseExpiresAt: new Date(AT.getTime() + RENEWAL_FLOOR_MS),
      owner: OWNER_A,
      recipient: 'closed@example.test',
    });
    expect(laterReservation).toMatchObject({ leaseExpiresAt: LEASE_END });
    expect(await fullRow(pool, laterId)).toMatchObject({
      lease_expires_at: LEASE_END,
    });
    await store.releaseDeferred({
      id: laterId,
      owner: OWNER_A,
      retryAt: AT,
    });
    // Renewal-first lock order, isolated to the lease predicate: the row
    // is otherwise claimable at AT (one spent attempt, last attempt ten
    // minutes ago, past the one-minute retry step for attempt 1), and its
    // pre-renewal lease expired eleven minutes ago. Only the renewed
    // lease (until AT+10m) can exclude B's claim; the paired control
    // below has the same attempt/retry state with an expired lease and is
    // claimed, so this fails if the renewal does not extend the lease.
    const renewedLeaseEnd = new Date(AT.getTime() + 10 * 60_000);
    const reservedAt = new Date(AT.getTime() - 10 * 60_000);
    const id = await seedClaimed(
      1,
      new Date(AT.getTime() - 11 * 60_000),
      OWNER_A,
    );
    let held: HeldRow | undefined;
    try {
      held = await holdRow(pool, id);
      const pendingReservation = store.reserveAttempt({
        id,
        attemptedAt: reservedAt,
        leaseExpiresAt: renewedLeaseEnd,
        owner: OWNER_A,
        recipient: 'closed@example.test',
      });
      await waitForBlockedBy(pool, held.holderPid);
      await held.release();
      const reservation = await pendingReservation;
      expect(reservation).toMatchObject({
        leaseExpiresAt: renewedLeaseEnd,
      });
    } finally {
      await held?.release();
    }
    expect(await fullRow(pool, id)).toMatchObject({
      attempts: 2,
      lease_owner: OWNER_A,
      lease_expires_at: renewedLeaseEnd,
    });
    const early = await store.claim({
      owner: OWNER_B,
      limit: 10,
      leaseMs: DEFAULT_BATCH_LEASE_MS,
      now: AT,
      ids: [id],
    });
    expect(early.map((row) => row.id)).not.toContain(id);
    const controlId = await seedClaimed(
      1,
      new Date(AT.getTime() - 11 * 60_000),
      OWNER_A,
    );
    const control = await store.claim({
      owner: OWNER_B,
      limit: 10,
      leaseMs: DEFAULT_BATCH_LEASE_MS,
      now: AT,
      ids: [controlId],
    });
    expect(control.map((row) => row.id)).toEqual([controlId]);
    // Late known outcome after the renewed lease instant, still queued and
    // owned by the original worker: settles (ADR-0241).
    const late = new Date(renewedLeaseEnd.getTime() + 60_000);
    await store.recordFirstProviderHandoff({
      id,
      owner: OWNER_A,
      handedOffAt: late,
      providerMessageId: 'late-message',
    });
    await store.markProviderAccepted({
      id,
      attemptedAt: late,
      owner: OWNER_A,
      providerMessageId: 'late-message',
    });
    expect(await fullRow(pool, id)).toMatchObject({
      status: 'provider_accepted',
      attempts: 2,
      provider_message_id: 'late-message',
      lease_owner: null,
      payload_present: false,
    });
    await expect(
      store.markFailed({
        id,
        failedAt: late,
        errorCode: 'timeout',
        owner: OWNER_A,
      }),
    ).rejects.toThrow('Email delivery request is not in a queued state');
    expect(await fullRow(pool, id)).toMatchObject({
      status: 'provider_accepted',
      provider_message_id: 'late-message',
    });
  }, 30_000);

  it('insufficient remaining protection refunds the attempt, defers 60 seconds from the fresh decision, and keeps the rate and daily charges', async () => {
    await resetIdentityTables(pool);
    const charges = await capacityCharges(pool);
    let fixture: Awaited<ReturnType<typeof providerFixture>> | undefined;
    try {
      fixture = await providerFixture();
      let now = AT.getTime();
      const store = PostgresEmailDispatchStore.withKeyring(client, secrets);
      const id = await seed(pool, 2);
      const poller = makePoller({
        client,
        pool,
        store,
        url: fixture.url,
        owner: 'insufficient-protection',
        now: () => new Date(now),
        batchSize: 1,
        sendRateLimiter: charges.limiter,
      });
      // The injected clock advances during reservation so the confirmed
      // lease keeps less than the 15-second handoff minimum (#1348): the
      // poller must start no provider call, refund the attempt, and defer.
      const reserve = store.reserveAttempt.bind(store);
      store.reserveAttempt = async (input) => {
        const result = await reserve(input);
        now += RENEWAL_FLOOR_MS - HANDOFF_MINIMUM_MS + 1;
        return result;
      };
      const summary = await poller.runOnce({ requestIds: [id] });
      expect(summary.deferred).toBe(1);
      expect(fixture.calls).toEqual([]);
      expect(await fullRow(pool, id)).toMatchObject({
        status: 'queued',
        attempts: 2,
        last_attempt_at: PREVIOUS_AT,
        lease_owner: null,
        lease_expires_at: new Date(now + INSUFFICIENT_DEFER_MS),
        payload_present: true,
      });
      const chargedSlot = await charges.rateSlot();
      expect(chargedSlot).toMatch(/^\d+$/);
      // A one-per-minute limiter over the same Redis rejects the next
      // reservation, so the refund kept the charge instead of returning it.
      const strictLimiter = new RedisEmailSendRateLimiter(
        sandboxTestRedisUrl(),
        1,
        60_000,
        charges.redis,
      );
      expect(await strictLimiter.reserve()).toMatchObject({ reserved: false });
      expect(await charges.rateSlot()).toBe(chargedSlot);
      expect(await charges.dailyUsed()).toBe(1);
    } finally {
      await cleanupAll([
        () => fixture?.close(),
        () => charges.cleanup(),
        () => resetIdentityTables(pool),
      ]);
    }
  }, 30_000);

  it('keeps the pre-emit flush position while retryable, then advances it after consumer restart and settlement', async () => {
    await resetIdentityTables(pool);
    const charges = await capacityCharges(pool);
    let consumer: InstanceType<typeof EmailOutboxWalConsumer> | undefined;
    let harness: ReturnType<typeof discoveryHarness> | undefined;
    let scenario: Awaited<ReturnType<typeof crashedRefundScenario>> | undefined;
    try {
      scenario = await crashedRefundScenario(
        pool,
        'refund_wal',
        'commit_unacknowledged',
      );
      const id = scenario.id;
      expect(scenario.row).toMatchObject({
        status: 'queued',
        attempts: 2,
        last_attempt_at: PREVIOUS_AT,
        lease_owner: null,
        lease_expires_at: RETRY_AT,
        first_provider_handoff_at: AT,
      });
      expect(scenario.fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      expect(await charges.rateSlot()).toMatch(/^\d+$/);
      expect(await charges.dailyUsed()).toBe(1);
      // The slot's confirmed flush before the emit: the newest position
      // acknowledgement may already have reached. The consumer's own
      // commit end for the emit is not readable from SQL, so the contract
      // is proved against this boundary instead.
      const slotName = scenario.held.slot;
      const preEmitFlush = await confirmedLsn(pool, slotName);
      const store = PostgresEmailDispatchStore.withKeyring(
        client,
        secrets,
        slotName,
      );
      let now = new Date(RETRY_AT.getTime() - 1);
      const poller = makePoller({
        client,
        pool,
        store,
        url: scenario.fixture.url,
        owner: 'wal-replacement',
        now: () => now,
        sendRateLimiter: charges.limiter,
      });
      harness = discoveryHarness({ store, poller, slot: slotName });
      consumer = harness.startConsumer();
      if (
        !(await waitFor(
          () =>
            scenario?.held.inactive().then((active) => !active) ??
            Promise.resolve(false),
          5_000,
        ))
      ) {
        throw new Error(
          `Consumer did not connect to replication slot ${slotName}`,
        );
      }
      await emitDelivery(pool, id);
      // The walsender is connected (slot active above), but a request that is
      // not yet retryable has no public admission signal, so this is a
      // declared bounded observation rather than a completed-work wait.
      // real-timer-ok: bounded observation of a deferred request.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'queued',
        attempts: 2,
        lease_expires_at: RETRY_AT,
      });
      // This boundary alone does not distinguish WAL admission from startup
      // discovery of the existing row or prove a checkpoint was created.
      await expect(lsnAfter(pool, slotName, preEmitFlush)).resolves.toBe(false);
      expect(scenario.fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      now = RETRY_AT;
      consumer = await restartConsumerUntilTerminal({
        consumer,
        harness,
        held: scenario.held,
        pool,
        id,
      });
      // After settlement the consumer acknowledges past the pre-emit
      // position. No exact commit-end LSN or checkpoint rebuild is claimed.
      expect(
        await waitFor(() => lsnAfter(pool, slotName, preEmitFlush), 10_000),
      ).toBe(true);
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'provider_accepted',
        attempts: 3,
        first_provider_handoff_at: AT,
        lease_owner: null,
        lease_expires_at: null,
      });
      expect(scenario.fixture.calls).toEqual([
        { key: id, outcome: 409 },
        { key: id, outcome: 202 },
      ]);
      expect(await charges.dailyUsed()).toBe(2);
    } finally {
      await cleanupAll([
        () => consumer?.onApplicationShutdown(),
        () => harness?.scheduler.onApplicationShutdown(),
        () => scenario?.release(),
        () => scenario?.fixture.close(),
        () => charges.cleanup(),
        () => resetIdentityTables(pool),
      ]);
    }
  }, 120_000);

  it('pre-commit death leaves the reservation spent with both charges, and consumer recovery terminalizes it once without a second refund', async () => {
    await resetIdentityTables(pool);
    const charges = await capacityCharges(pool);
    let consumer: InstanceType<typeof EmailOutboxWalConsumer> | undefined;
    let harness: ReturnType<typeof discoveryHarness> | undefined;
    let scenario: Awaited<ReturnType<typeof crashedRefundScenario>> | undefined;
    try {
      scenario = await crashedRefundScenario(
        pool,
        'refund_precommit',
        'release_failed',
      );
      const id = scenario.id;
      // The accepted #1348/#2343 crash boundary: death before refund commit
      // leaves the reservation spent (attempts stays 3).
      expect(scenario.row).toMatchObject({
        status: 'queued',
        attempts: 3,
        last_attempt_at: AT,
        lease_owner: 'refund-crash-worker',
        lease_expires_at: LEASE_END,
      });
      expect(scenario.fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      const slotAfterDeath = await charges.rateSlot();
      expect(slotAfterDeath).toMatch(/^\d+$/);
      expect(await charges.dailyUsed()).toBe(1);
      const store = PostgresEmailDispatchStore.withKeyring(
        client,
        secrets,
        scenario.held.slot,
      );
      const exposed = new Date(AT.getTime() + 10 * 60_000);
      // The production claim predicate keeps an exhausted, non-terminal row
      // out of a retry even though the lease has lapsed.
      expect(
        await store.claim({
          owner: 'precommit-probe',
          limit: 1,
          leaseMs: DEFAULT_BATCH_LEASE_MS,
          now: exposed,
          ids: [id],
        }),
      ).toEqual([]);
      const poller = makePoller({
        client,
        pool,
        store,
        url: scenario.fixture.url,
        owner: 'precommit-replacement',
        now: () => exposed,
        sendRateLimiter: charges.limiter,
      });
      harness = discoveryHarness({
        store,
        poller,
        slot: scenario.held.slot,
      });
      consumer = harness.startConsumer();
      expect(
        await waitFor(
          async () => (await rowOf(pool, id)).status === 'failed',
          10_000,
        ),
      ).toBe(true);
      expect(await rowOf(pool, id)).toMatchObject({
        status: 'failed',
        attempts: 3,
        last_error_code: 'outcome_unknown',
        lease_owner: null,
      });
      expect(scenario.fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      // Neither the death nor the terminal recovery returns the rate charge.
      expect(await charges.rateSlot()).toBe(slotAfterDeath);
      expect(await charges.dailyUsed()).toBe(1);
      // A further retry pass cannot terminalize again: the failed row is not
      // a candidate, so the provider key and completion instant stay put.
      const terminalRow = await fullRow(pool, id);
      expect(
        (await poller.runOnce({ requestIds: [id] })).providerAccepted,
      ).toBe(0);
      expect(scenario.fixture.calls).toHaveLength(1);
      expect(await fullRow(pool, id)).toMatchObject({
        status: 'failed',
        attempts: 3,
        last_error_code: 'outcome_unknown',
        completed_at: terminalRow.completed_at,
      });
      expect(scenario.fixture.calls).toEqual([{ key: id, outcome: 409 }]);
      expect(await charges.rateSlot()).toBe(slotAfterDeath);
      expect(await charges.dailyUsed()).toBe(1);
    } finally {
      await cleanupAll([
        () => consumer?.onApplicationShutdown(),
        () => harness?.scheduler.onApplicationShutdown(),
        () => scenario?.release(),
        () => scenario?.fixture.close(),
        () => charges.cleanup(),
        () => resetIdentityTables(pool),
      ]);
    }
  }, 120_000);

  it('a lost refund acknowledgement followed by a newer reservation fences the crashed owner', async () => {
    await resetIdentityTables(pool);
    let fixture: Awaited<ReturnType<typeof providerFixture>> | undefined;
    let release: (() => Promise<void>) | undefined;
    try {
      const crashed = await crashedRefundScenario(
        pool,
        'refund_lost_ack_takeover',
        'commit_unacknowledged',
      );
      fixture = crashed.fixture;
      release = () => crashed.release();
      const id = crashed.id;
      expect(crashed.row).toMatchObject({
        status: 'queued',
        attempts: 2,
        last_attempt_at: PREVIOUS_AT,
        lease_owner: null,
        lease_expires_at: RETRY_AT,
      });
      expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);

      const store = PostgresEmailDispatchStore.withKeyring(client, secrets);
      const claims = await store.claim({
        owner: OWNER_B,
        limit: 1,
        leaseMs: DEFAULT_BATCH_LEASE_MS,
        now: RETRY_AT,
        ids: [id],
      });
      expect(claims.map(({ id: claimedId }) => claimedId)).toEqual([id]);
      const replacement = await store.reserveAttempt({
        id,
        attemptedAt: RETRY_AT,
        leaseExpiresAt: new Date(RETRY_AT.getTime() + DEFAULT_BATCH_LEASE_MS),
        owner: OWNER_B,
        recipient: 'closed@example.test',
      });
      if (typeof replacement === 'string')
        throw new Error('replacement reservation was refused');
      const reserved = await fullRow(pool, id);
      expect(reserved).toMatchObject({
        status: 'queued',
        attempts: 3,
        last_attempt_at: RETRY_AT,
        lease_owner: OWNER_B,
        lease_expires_at: replacement.leaseExpiresAt,
      });

      await store.releaseUnspentAttempt({
        id,
        owner: 'refund-crash-worker',
        previousAttempts: crashed.row.attempts,
        previousAttemptAt: crashed.row.last_attempt_at,
        retryAt: RETRY_AT,
      });
      await expect(
        store.markProviderAccepted({
          id,
          attemptedAt: AT,
          owner: 'refund-crash-worker',
          providerMessageId: 'stale-message',
        }),
      ).rejects.toThrow('Email delivery request is not in a queued state');
      expect(await fullRow(pool, id)).toEqual(reserved);
      expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
    } finally {
      await cleanupAll([
        () => release?.(),
        () => fixture?.close(),
        () => resetIdentityTables(pool),
      ]);
    }
  }, 120_000);

  it('sees an unacknowledged terminal message again after replay from the safe boundary, without a second handoff', async () => {
    await resetIdentityTables(pool);
    let replay: Awaited<ReturnType<typeof replayFixture>> | undefined;
    let consumer: InstanceType<typeof EmailOutboxWalConsumer> | undefined;
    try {
      replay = await replayFixture('refund_replay', 'replay-owner');
      const { held, harness, sent } = replay;
      // The request is already terminal before any consumer runs, and its
      // message was never acknowledged: the slot's confirmed flush still
      // sits before the emit commit when the consumer first connects.
      const replaySlot = held.slot;
      const safeBefore = await confirmedLsn(pool, replaySlot);
      const first = await seed(pool, 1);
      await emitDelivery(pool, first);
      await storeDirectTerminal(pool, first);
      consumer = harness.startConsumer();
      // The confirmed flush can only pass the pre-connect boundary by
      // acknowledging the unacknowledged emit commit, so its advance is the
      // replay observation; the terminal row must not be handed off again.
      await awaitFlushAdvance(pool, replaySlot, safeBefore);
      expect(sent).toEqual([]);
      await consumer.onApplicationShutdown();
      consumer = undefined;
      expect(await waitFor(() => held.inactive(), 5_000)).toBe(true);
      expect(sent.filter((key) => key === first)).toHaveLength(0);
      expect(await rowOf(pool, first)).toMatchObject({
        status: 'provider_accepted',
        attempts: 1,
      });
    } finally {
      await cleanupAll([
        () => consumer?.onApplicationShutdown(),
        () => replay?.harness.scheduler.onApplicationShutdown(),
        () => replay?.setup.release(),
        () => resetIdentityTables(pool),
      ]);
    }
  }, 120_000);

  // Pending #2220 (merged upstream in PR #2350, absent from this
  // suite's pinned baseline 994c16ead): reconnect during partial WAL admission
  // must rebuild connection-owned checkpoint state so old continuations
  // cannot mutate replacement checkpoints, the safe acknowledgement
  // position, admission retry scheduling, or dispatch state, while pending
  // and active dispatch work and retry timers survive. That behavior is
  // absent from the pinned baseline 994c16ead, so this case is pending: it
  // records the blocker and asserts only terminal-state preservation
  // across consumer restart (the pre-reconnect terminal row and the
  // unchanged sent array). It does not claim partial-admission
  // preservation, connection-owned checkpoint rebuild, or a fresh
  // post-reconnect dispatch observation.
  it('pending #2220: reconnect during partial admission (records current-source floor only)', async () => {
    await resetIdentityTables(pool);
    let replay: Awaited<ReturnType<typeof replayFixture>> | undefined;
    let consumer: InstanceType<typeof EmailOutboxWalConsumer> | undefined;
    try {
      replay = await replayFixture('refund_pending2220', 'pending-owner');
      const { held, harness, sent } = replay;
      // Floor observable on the pinned baseline: a request already
      // terminal before the consumer starts keeps its terminal state and
      // is never handed off, before or after the consumer restart. Fresh
      // post-reconnect dispatch observation is not claimed.
      const safeBefore = await confirmedLsn(pool, held.slot);
      const first = await seed(pool, 1);
      await emitDelivery(pool, first);
      await storeDirectTerminal(pool, first);
      consumer = harness.startConsumer();
      await awaitFlushAdvance(pool, held.slot, safeBefore);
      expect(sent).toEqual([]);
      await consumer.onApplicationShutdown();
      consumer = undefined;
      expect(await waitFor(() => held.inactive(), 5_000)).toBe(true);
      consumer = harness.startConsumer();
      if (
        !(await waitFor(() => held.inactive().then((value) => !value), 5_000))
      ) {
        throw new Error(
          `replacement consumer did not connect to replication slot ${held.slot}`,
        );
      }
      expect(
        await waitFor(
          async () => (await rowOf(pool, first)).status === 'provider_accepted',
          10_000,
        ),
      ).toBe(true);
      expect(sent.filter((key) => key === first)).toHaveLength(0);
    } finally {
      await cleanupAll([
        () => consumer?.onApplicationShutdown(),
        () => replay?.harness.scheduler.onApplicationShutdown(),
        () => replay?.setup.release(),
        () => resetIdentityTables(pool),
      ]);
    }
  }, 120_000);

  it('lifecycle shutdown during a pending read starts no new admission, acknowledgement, or retry, and late results leave durable state unchanged', async () => {
    await resetIdentityTables(pool);
    // The isolated registry keeps the one-way shutdown flag from leaking into
    // later suites in the shared database-lane process.
    await jest.isolateModulesAsync(async () => {
      const { beginShutdown } = await import(
        '@/common/http/runtime/background-work-drain'
      );
      const { EmailOutboxPollerScheduler: IsolatedScheduler } = await import(
        '@/modules/auth/email-delivery/infrastructure/poller-scheduler/email-outbox-poller.scheduler'
      );
      let store: PostgresEmailDispatchStore;
      let reads = 0;
      let releaseRead: ((ids: ReadonlyMap<string, string>) => void) | undefined;
      const gated = new Promise<ReadonlyMap<string, string>>((resolve) => {
        releaseRead = resolve;
      });
      const sent: string[] = [];
      let scheduler: EmailOutboxPollerScheduler | undefined;
      let setup: Awaited<ReturnType<typeof heldPublicationSlot>> | undefined;
      let held: Awaited<ReturnType<typeof heldSlot>> | undefined;
      let consumer: InstanceType<typeof EmailOutboxWalConsumer> | undefined;
      try {
        setup = await heldPublicationSlot(pool, 'refund_shutdown');
        held = setup.held;
        store = PostgresEmailDispatchStore.withKeyring(
          client,
          secrets,
          held.slot,
        );
        // The spy is a synchronization gate, not a call-order assertion: it holds
        // the consumer's real first read so shutdown can start mid-read.
        const readKinds = store.readKinds.bind(store);
        jest.spyOn(store, 'readKinds').mockImplementation(async (ids) => {
          reads += 1;
          if (reads === 1) return gated;
          return readKinds(ids);
        });
        const poller = recordingPoller({
          client,
          store,
          owner: 'shutdown-owner',
          now: () => new Date(),
          sent,
        });
        scheduler = new IsolatedScheduler({
          poller,
          enabled: false,
        });
        consumer = new EmailOutboxWalConsumer({
          applicationScope: 'production',
          replicationUrl: testDatabaseUrl(),
          store,
          scheduler,
          slotName: held.slot,
          readConfirmedLsn: () => store.readWalConfirmedLsn(),
        });
        consumer.onModuleInit();
        expect(
          await waitFor(
            async () => !(await (held?.inactive() ?? Promise.resolve(true))),
            30_000,
          ),
        ).toBe(true);
        const id = await seed(pool, 0);
        await emitDelivery(pool, id);
        expect(await waitFor(() => reads >= 1, 5_000)).toBe(true);
        const before = await fullRow(pool, id);
        const atShutdown = confirmedLsn(pool, held.slot);
        beginShutdown();
        scheduler.onApplicationShutdown();
        const shutdown = consumer.onApplicationShutdown();
        consumer = undefined;
        // Resolve with the real kind map: if the late continuation were
        // accepted it would create a checkpoint, admit the id, and dispatch.
        releaseRead?.(new Map([[id, 'account_closure_confirmation_email']]));
        await shutdown;
        const dispatched = await scheduler.dispatchRequests([id]);
        expect(dispatched).toEqual([]);
        expect(await fullRow(pool, id)).toEqual(before);
        expect(sent).toEqual([]);
        expect(await confirmedLsn(pool, held.slot)).toBe(await atShutdown);
      } finally {
        await cleanupAll([
          () => consumer?.onApplicationShutdown(),
          () => scheduler?.onApplicationShutdown(),
          () => setup?.release(),
          () => resetIdentityTables(pool),
        ]);
      }
    });
  }, 60_000);

  afterAll(async () => {
    await cleanupAll([
      () => resetIdentityTables(pool),
      () => client.close(),
      () => pool.end(),
    ]);
  });
});
