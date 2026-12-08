import { Logger } from '@nestjs/common';
import { LogicalReplicationService } from 'pg-logical-replication';

import {
  events,
  WalHarness,
  coalescedAcks,
  deferred,
  installFakeReplicationTransport,
  pump,
  pumpUntil,
} from '../../../../../../../test/support/auth/email-wal-consumer.spec-support';

const ROUTINE = 'organization_invite_email';
const NOTICE = 'password_changed_notification';
const RESET = 'password_reset_email';

function requestIds(count: number, offset = 0): string[] {
  return Array.from(
    { length: count },
    (_, index) => `edr_${(index + offset).toString().padStart(26, '0')}`,
  );
}

describe('email outbox WAL admission recovery', () => {
  let restoreTransport: () => void;
  let errors: { mock: { calls: unknown[][] } } & { mockRestore: () => void };
  let logs: { mock: { calls: unknown[][] } } & { mockRestore: () => void };
  let harness: WalHarness;

  beforeAll(() => {
    restoreTransport = installFakeReplicationTransport();
  });

  afterAll(() => {
    restoreTransport();
  });

  beforeEach(() => {
    jest.useFakeTimers();
    errors = jest.spyOn(Logger.prototype, 'error');
    logs = jest.spyOn(Logger.prototype, 'log');
    harness = new WalHarness();
  });

  afterEach(async () => {
    await harness.stop().catch(() => undefined);
    jest.useRealTimers();
    errors.mockRestore();
    logs.mockRestore();
  });

  async function drainStartupBacklog(
    failures = 1,
    failureKind?: string,
  ): Promise<readonly string[]> {
    const ids = requestIds(451);
    for (const id of ids) harness.insert(id, ROUTINE, 0);
    await harness.start();
    await pumpUntil(() => harness.queuedIdsCalls.length === 7);
    harness.failQueuedIds(failures, failureKind);
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    return ids;
  }

  async function holdCompletionRecoveryRead(): Promise<
    ReturnType<typeof deferred>
  > {
    await drainStartupBacklog();
    const gate = deferred();
    harness.holdQueuedIds(gate.promise);
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    return gate;
  }

  it('keeps the routine commit recoverable while a later reset uses its reserved position', async () => {
    harness.heldKinds.add(ROUTINE);
    await harness.start();
    await pumpUntil(() => harness.queuedIdsCalls.length >= 3);
    const startupCalls = harness.queuedIdsCalls.length;
    harness.failQueuedIds(2);
    const ids = requestIds(453);
    harness.deliver(
      '0/00000100',
      '0/00000200',
      ids.map((id) => ({ id, kind: ROUTINE })),
    );
    for (const id of ids) {
      const row = harness.rows.get(id);
      if (row !== undefined) row.attempts = 0;
    }

    await pumpUntil(() => errors.mock.calls.length >= 1);
    // The reset is committed after the blocked routine work. The interrupted
    // admission's protected reconciliation discovers it before WAL reaches it.
    const resetId = 'edr_00000000000000000000000453';
    harness.insert(resetId, RESET);
    await pump();
    expect(harness.rows.get(ids[450] ?? '')?.status).toBe('queued');
    expect(harness.rows.get(ids[452] ?? '')?.status).toBe('queued');
    expect(harness.clients).toHaveLength(1);
    expect(
      events(errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);

    // The second failed read waits the production five seconds.
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    const failedCalls = harness.queuedIdsCalls
      .slice(startupCalls)
      .filter(({ kinds }) => kinds[0] === RESET);
    expect((failedCalls[1]?.at ?? 0) - (failedCalls[0]?.at ?? 0)).toBe(5_000);
    expect(
      events(errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);

    // The read recovers and the reset uses its reserved position while the
    // routine commit is still held.
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(() => harness.handoffs.includes(resetId));
    expect(harness.handoffs).toEqual([resetId]);
    expect(harness.rows.get(ids[450] ?? '')?.status).toBe('queued');
    expect(harness.rows.get(ids[452] ?? '')?.status).toBe('queued');
    expect(
      ids.slice(450).every((id) => harness.rows.get(id)?.attempts === 0),
    ).toBe(true);
    const protectedReads = harness.queuedIdsCalls.slice(startupCalls);
    expect(protectedReads.every(({ limit }) => limit <= 100)).toBe(true);
    expect(
      protectedReads
        .filter(({ kinds }) => kinds[0] === RESET)
        .every(({ limit }) => limit <= 50),
    ).toBe(true);
    expect(harness.client.connection.acks).not.toContain('0/200');

    // Releasing the routine backlog frees the positions 451-453 need.
    harness.heldKinds.delete(ROUTINE);
    await jest.advanceTimersByTimeAsync(60_000);
    await pumpUntil(
      () =>
        [...harness.rows.values()].filter(
          (row) => row.status === 'provider_accepted',
        ).length === 454,
    );

    expect(harness.clients).toHaveLength(1);
    expect(harness.handoffs).toHaveLength(454);
    expect(new Set(harness.handoffs).size).toBe(454);
    expect(
      events(logs, 'email_outbox_wal_admission_read_recovered'),
    ).toHaveLength(1);
    expect(harness.client.connection.acks).toContain('0/200');
    expect(harness.confirmedLsn).toBe('0/200');
  });

  it('does not subscribe when shutdown begins during the confirmed-flush read', async () => {
    const gate = deferred();
    harness.holdConfirmedLsn(gate.promise);
    harness.begin();
    await pumpUntil(() => harness.confirmedLsnReads === 1);

    const shutdown = harness.consumer?.onApplicationShutdown();
    gate.resolve();
    await shutdown;

    expect(harness.clients).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops after shutdown when a pending kind read rejects', async () => {
    await harness.start();
    const gate = deferred();
    harness.holdKinds(gate.promise);
    const id = 'edr_00000000000000000000000001';
    harness.deliver('0/00000100', '0/00000100', [{ id, kind: NOTICE }]);
    await pumpUntil(() => harness.kindsReads === 1);

    const shutdown = harness.consumer?.onApplicationShutdown();
    await pump();
    gate.resolve();
    await pump();

    expect(jest.getTimerCount()).toBe(0);
    await shutdown;
    expect(harness.clients).toHaveLength(1);
    expect(harness.handoffs).toHaveLength(0);
  });

  it('logs one failure and one recovery for a completion-driven reconciliation read', async () => {
    harness.heldKinds.add(ROUTINE);
    for (const id of requestIds(450)) harness.insert(id, ROUTINE);
    await harness.start();
    await pumpUntil(() => harness.queuedIdsCalls.length >= 7);
    harness.failQueuedIds(1);
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(
      () =>
        events(errors, 'email_outbox_wal_admission_read_failed').length === 1,
    );
    expect(harness.handoffs).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(
      () =>
        events(logs, 'email_outbox_wal_admission_read_recovered').length === 1,
    );
    expect(
      events(errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);
  });

  it('recovers a routine-only read outage after admitted startup work fully drains', async () => {
    const ids = await drainStartupBacklog(3, ROUTINE);
    expect(harness.handoffs).toHaveLength(450);
    expect(harness.queuedIdsCalls).toHaveLength(10);
    const failedAt = harness.queuedIdsCalls.at(-1)?.at ?? 0;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await jest.advanceTimersByTimeAsync(4_999);
      await pump();
      expect(harness.queuedIdsCalls).toHaveLength(10 + attempt * 3);
      await jest.advanceTimersByTimeAsync(1);
      await pump();
      expect(harness.queuedIdsCalls).toHaveLength(13 + attempt * 3);
      expect(
        events(errors, 'email_outbox_wal_admission_read_failed'),
      ).toHaveLength(1);
      expect(
        events(logs, 'email_outbox_wal_admission_read_recovered'),
      ).toHaveLength(0);
      expect(harness.queuedIdsCalls.at(-1)?.at).toBe(
        failedAt + (attempt + 1) * 5_000,
      );
    }
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    expect(harness.handoffs).toHaveLength(451);
    expect(new Set(harness.handoffs)).toEqual(new Set(ids));
    expect(
      [...harness.rows.values()].every(
        (row) => row.status === 'provider_accepted',
      ),
    ).toBe(true);
    expect(
      events(errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);
    expect(
      events(logs, 'email_outbox_wal_admission_read_recovered'),
    ).toHaveLength(1);
    const readsAfterRecovery = harness.queuedIdsCalls.length;
    await jest.advanceTimersByTimeAsync(300_000);
    await pump();
    expect(harness.queuedIdsCalls).toHaveLength(readsAfterRecovery);
    expect(harness.clients).toHaveLength(1);
    // Only the connection-owned standby-status schedule remains.
    expect(jest.getTimerCount()).toBe(1);
  });

  it('ignores a successful startup read released as its connection ends', async () => {
    const gate = deferred();
    harness.holdQueuedIds(gate.promise);
    await harness.start();
    await pumpUntil(() => harness.queuedIdsCalls.length === 1);
    const id = 'edr_00000000000000000000000001';
    harness.insert(id, RESET, 0);
    harness.client.terminate();
    // Release the read only once the old connection is closed and the loop is
    // in its reconnect wait, so the stale answer cannot be admitted.
    await pumpUntil(() => jest.getTimerCount() === 1);
    gate.resolve();
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    expect(harness.clients).toHaveLength(1);
    expect(harness.handoffs).toEqual([]);
    expect(harness.client.connection.acks).toEqual([]);

    await jest.advanceTimersByTimeAsync(4_900);
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    expect(harness.clients).toHaveLength(2);
    expect(harness.handoffs).toEqual([id]);
  });

  it('cancels the last-completion recovery timer at shutdown', async () => {
    await drainStartupBacklog();
    expect(harness.handoffs).toHaveLength(450);
    // The last-completion recovery timer plus the heartbeat interval.
    expect(jest.getTimerCount()).toBe(2);
    await harness.stop();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(300_000);
    await pump();
    expect(harness.queuedIdsCalls).toHaveLength(8);
    expect(harness.handoffs).toHaveLength(450);
    expect(harness.clients).toHaveLength(1);
    expect(events(logs, 'email_outbox_wal_admission_read_recovered')).toEqual(
      [],
    );
  });

  it.each(['resolve', 'reject'] as const)(
    'fences an in-flight last-completion recovery read that later %ss after shutdown',
    async (outcome) => {
      const gate = await holdCompletionRecoveryRead();
      expect(harness.queuedIdsCalls).toHaveLength(9);
      await harness.stop();
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('old recovery read'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.queuedIdsCalls).toHaveLength(9);
      expect(harness.handoffs).toHaveLength(450);
      expect(events(logs, 'email_outbox_wal_admission_read_recovered')).toEqual(
        [],
      );
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'fences an old recovery read that %ss after replacement recovers the suffix',
    async (outcome) => {
      const gate = await holdCompletionRecoveryRead();
      expect(harness.queuedIdsCalls).toHaveLength(9);
      harness.client.terminate();
      await pump();
      await jest.advanceTimersByTimeAsync(5_000);
      await pump();
      await jest.advanceTimersByTimeAsync(100);
      await pump();
      expect(harness.clients).toHaveLength(2);
      expect(new Set(harness.handoffs)).toEqual(new Set(requestIds(451)));
      const newId = 'edr_00000000000000000000000999';
      harness.insert(newId, RESET, 0);
      const readsBeforeOldResult = harness.queuedIdsCalls.length;
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('old recovery read'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();
      expect(harness.queuedIdsCalls).toHaveLength(readsBeforeOldResult);
      expect(harness.handoffs).toHaveLength(451);
      expect(harness.rows.get(newId)?.attempts).toBe(0);
      // The replacement connection keeps its own heartbeat interval.
      expect(jest.getTimerCount()).toBe(1);
      expect(events(logs, 'email_outbox_wal_admission_read_recovered')).toEqual(
        [],
      );
    },
  );

  it('holds feedback at an unfinished commit while a later commit settles', async () => {
    await harness.start();
    const early = 'edr_00000000000000000000000001';
    const late = 'edr_00000000000000000000000002';
    harness.retryLater(early);
    harness.deliver('0/00000100', '0/00000100', [{ id: early, kind: NOTICE }]);
    if (harness.rows.get(early) !== undefined) {
      harness.rows.get(early)!.attempts = 0;
    }
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(() => harness.rows.get(early)?.attempts === 1);
    harness.deliver('0/00000200', '0/00000200', [{ id: late, kind: NOTICE }]);
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(
      () => harness.rows.get(late)?.status === 'provider_accepted',
    );

    expect(harness.rows.get(early)?.status).toBe('queued');
    expect(harness.client.connection.acks).toEqual([]);

    harness.client.heartbeat('0/00000400');
    await pump();
    expect(harness.client.connection.acks).toEqual(['0/A']);
    expect(harness.confirmedLsn).toBe('0/A');

    harness.settle(early);
    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(
      () => harness.rows.get(early)?.status === 'provider_accepted',
    );
    expect(coalescedAcks(harness.client.connection.acks)).toEqual([
      '0/A',
      '0/100',
      '0/200',
    ]);
    expect(harness.confirmedLsn).toBe('0/200');
  });

  it('recovers a partially admitted 453-request commit on a replacement connection', async () => {
    harness.heldKinds.add(ROUTINE);
    await harness.start();
    await pumpUntil(() => harness.queuedIdsCalls.length >= 3);
    const ids = requestIds(453);
    const gate = deferred();
    harness.holdQueuedIds(gate.promise);
    harness.deliver(
      '0/00000100',
      '0/00000200',
      ids.map((id) => ({ id, kind: ROUTINE })),
    );
    for (const id of ids) {
      const row = harness.rows.get(id);
      if (row !== undefined) row.attempts = 0;
    }
    await pumpUntil(() => harness.queuedIdsCalls.length >= 4);
    expect(
      ids.slice(450).every((id) => harness.rows.get(id)?.status === 'queued'),
    ).toBe(true);

    harness.client.terminate();
    await pump();
    await jest.advanceTimersByTimeAsync(5_000);
    await pumpUntil(() => harness.clients.length === 2);
    harness.client.deliver('0/00000100', '0/00000200', ids);

    // The old admission read rejects only after the replacement starts.
    gate.reject(new Error('old read rejected'));
    await pump();
    expect(harness.clients[0]?.connection.acks).toEqual([]);
    expect(harness.confirmedLsn).toBe('0/0000000A');
    expect(
      events(errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(0);

    harness.heldKinds.delete(ROUTINE);
    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(
      () =>
        [...harness.rows.values()].filter(
          (row) => row.status === 'provider_accepted',
        ).length === 453,
    );
    expect(harness.clients).toHaveLength(2);
    expect(coalescedAcks(harness.clients[1]?.connection.acks ?? [])).toEqual([
      '0/200',
    ]);
    expect(harness.confirmedLsn).toBe('0/200');
    expect(harness.handoffs).toHaveLength(453);
    expect(new Set(harness.handoffs).size).toBe(453);
  });

  it('does not let an old in-flight acknowledgement remove a replacement checkpoint', async () => {
    type Acknowledge = typeof LogicalReplicationService.prototype.acknowledge;
    const realAcknowledge = Object.getOwnPropertyDescriptor(
      LogicalReplicationService.prototype,
      'acknowledge',
    )?.value as Acknowledge;
    let gate: Promise<void> | undefined;
    const acknowledge = jest
      .spyOn(LogicalReplicationService.prototype, 'acknowledge')
      .mockImplementation(function (
        this: LogicalReplicationService,
        lsn: string,
        ping?: boolean,
      ) {
        const held = gate;
        gate = undefined;
        if (held === undefined) return realAcknowledge.call(this, lsn, ping);
        return held.then(() => realAcknowledge.call(this, lsn, ping));
      });
    try {
      await harness.start();
      const first = 'edr_00000000000000000000000001';
      const second = 'edr_00000000000000000000000002';
      const held = deferred();
      gate = held.promise;
      harness.deliver('0/00000100', '0/00000100', [
        { id: first, kind: NOTICE },
      ]);
      await jest.advanceTimersByTimeAsync(100);
      await pumpUntil(
        () => harness.rows.get(first)?.status === 'provider_accepted',
      );
      // The first completion's ACK is held; the second completion's ACK is
      // queued behind it on the old connection.
      harness.deliver('0/00000200', '0/00000200', [
        { id: second, kind: NOTICE },
      ]);
      await jest.advanceTimersByTimeAsync(100);
      await pumpUntil(
        () => harness.rows.get(second)?.status === 'provider_accepted',
      );

      harness.client.terminate();
      await pump();
      await jest.advanceTimersByTimeAsync(5_000);
      await pumpUntil(() => harness.clients.length === 2);
      harness.client.deliver('0/00000100', '0/00000100', [first]);
      harness.client.deliver('0/00000200', '0/00000200', [second]);
      held.resolve();
      await pump();

      expect(harness.clients[0]?.connection.acks).toEqual([]);
      expect(harness.confirmedLsn).toBe('0/0000000A');

      await jest.advanceTimersByTimeAsync(100);
      await pumpUntil(() => harness.confirmedLsn === '0/200');
      expect(harness.clients[1]?.connection.acks).toEqual(['0/100', '0/200']);
      expect(harness.handoffs).toEqual([first, second]);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('stops connection-owned admission when shutdown begins during a read', async () => {
    harness.held = true;
    const backlog = requestIds(450);
    for (const id of backlog) harness.insert(id, ROUTINE);
    await harness.start();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    const blockedRead = deferred();
    harness.holdQueuedIds(blockedRead.promise);
    const blocked = 'edr_00000000000000000000000451';
    harness.deliver('0/00000100', '0/00000150', [
      { id: blocked, kind: ROUTINE },
    ]);
    await pumpUntil(() => harness.queuedIdsCalls.length >= 4);

    const shutdown = harness.consumer?.onApplicationShutdown();
    blockedRead.resolve();
    await jest.advanceTimersByTimeAsync(5_000);
    await shutdown;

    expect(harness.clients).toHaveLength(1);
    expect(harness.rows.get(blocked)?.status).toBe('queued');
    expect(
      events(logs, 'email_outbox_wal_admission_read_recovered'),
    ).toHaveLength(0);
  });
});
