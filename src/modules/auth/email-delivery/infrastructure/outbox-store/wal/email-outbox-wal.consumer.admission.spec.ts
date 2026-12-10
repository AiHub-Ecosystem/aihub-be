import {
  events,
  NOTICE,
  RESET,
  ROUTINE,
  deferred,
  pump,
  pumpUntil,
  registerWalAdmissionLifecycle,
  requestIds,
} from '../../../../../../../test/support/auth/email-wal-consumer.spec-support';

describe('email outbox WAL admission recovery', () => {
  const wal = registerWalAdmissionLifecycle();
  const { ctx } = wal;
  it('keeps the routine commit recoverable while a later reset uses its reserved position', async () => {
    wal.harness.heldKinds.add(ROUTINE);
    await wal.harness.start();
    await pumpUntil(() => wal.harness.queuedIdsCalls.length >= 3);
    const startupCalls = wal.harness.queuedIdsCalls.length;
    wal.harness.failQueuedIds(2);
    const ids = requestIds(453);
    wal.harness.deliver(
      '0/00000100',
      '0/00000200',
      ids.map((id) => ({ id, kind: ROUTINE })),
    );
    for (const id of ids) {
      const row = wal.harness.rows.get(id);
      if (row !== undefined) row.attempts = 0;
    }

    await pumpUntil(() => wal.errors.mock.calls.length >= 1);
    // The reset is committed after the blocked routine work. The interrupted
    // admission's protected reconciliation discovers it before WAL reaches it.
    const resetId = 'edr_00000000000000000000000453';
    wal.harness.insert(resetId, RESET);
    await pump();
    expect(wal.harness.rows.get(ids[450] ?? '')?.status).toBe('queued');
    expect(wal.harness.rows.get(ids[452] ?? '')?.status).toBe('queued');
    expect(wal.harness.clients).toHaveLength(1);
    expect(
      events(wal.errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);

    // The second failed read waits the production five seconds.
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    const failedCalls = wal.harness.queuedIdsCalls
      .slice(startupCalls)
      .filter(({ kinds }) => kinds[0] === RESET);
    expect((failedCalls[1]?.at ?? 0) - (failedCalls[0]?.at ?? 0)).toBe(5_000);
    expect(
      events(wal.errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);

    // The read recovers and the reset uses its reserved position while the
    // routine commit is still held.
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(() => wal.harness.handoffs.includes(resetId));
    expect(wal.harness.handoffs).toEqual([resetId]);
    expect(wal.harness.rows.get(ids[450] ?? '')?.status).toBe('queued');
    expect(wal.harness.rows.get(ids[452] ?? '')?.status).toBe('queued');
    expect(
      ids.slice(450).every((id) => wal.harness.rows.get(id)?.attempts === 0),
    ).toBe(true);
    const protectedReads = wal.harness.queuedIdsCalls.slice(startupCalls);
    expect(protectedReads.every(({ limit }) => limit <= 100)).toBe(true);
    expect(
      protectedReads
        .filter(({ kinds }) => kinds[0] === RESET)
        .every(({ limit }) => limit <= 50),
    ).toBe(true);
    expect(wal.harness.client.connection.acks).not.toContain('0/200');

    // Releasing the routine backlog frees the positions 451-453 need.
    wal.harness.heldKinds.delete(ROUTINE);
    await jest.advanceTimersByTimeAsync(60_000);
    await pumpUntil(
      () =>
        [...wal.harness.rows.values()].filter(
          (row) => row.status === 'provider_accepted',
        ).length === 454,
    );

    expect(wal.harness.clients).toHaveLength(1);
    expect(wal.harness.handoffs).toHaveLength(454);
    expect(new Set(wal.harness.handoffs).size).toBe(454);
    expect(
      events(wal.logs, 'email_outbox_wal_admission_read_recovered'),
    ).toHaveLength(1);
    expect(wal.harness.client.connection.acks).toContain('0/200');
    expect(wal.harness.confirmedLsn).toBe('0/200');
  });

  it('does not subscribe when shutdown begins during the confirmed-flush read', async () => {
    const gate = deferred();
    wal.harness.holdConfirmedLsn(gate.promise);
    wal.harness.begin();
    await pumpUntil(() => wal.harness.confirmedLsnReads === 1);

    const shutdown = wal.harness.consumer?.onApplicationShutdown();
    gate.resolve();
    await shutdown;

    expect(wal.harness.clients).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops after shutdown when a pending kind read rejects', async () => {
    await wal.harness.start();
    const gate = deferred();
    wal.harness.holdKinds(gate.promise);
    const id = 'edr_00000000000000000000000001';
    wal.harness.deliver('0/00000100', '0/00000100', [{ id, kind: NOTICE }]);
    await pumpUntil(() => wal.harness.kindsReads === 1);

    const shutdown = wal.harness.consumer?.onApplicationShutdown();
    await pump();
    gate.resolve();
    await pump();

    expect(jest.getTimerCount()).toBe(0);
    await shutdown;
    expect(wal.harness.clients).toHaveLength(1);
    expect(wal.harness.handoffs).toHaveLength(0);
  });

  it('logs one failure and one recovery for a completion-driven reconciliation read', async () => {
    wal.harness.heldKinds.add(ROUTINE);
    for (const id of requestIds(450)) wal.harness.insert(id, ROUTINE);
    await wal.harness.start();
    await pumpUntil(() => wal.harness.queuedIdsCalls.length >= 7);
    wal.harness.failQueuedIds(1);
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(
      () =>
        events(wal.errors, 'email_outbox_wal_admission_read_failed').length ===
        1,
    );
    expect(wal.harness.handoffs).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(
      () =>
        events(wal.logs, 'email_outbox_wal_admission_read_recovered').length ===
        1,
    );
    expect(
      events(wal.errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);
  });

  it('recovers a routine-only read outage after admitted startup work fully drains', async () => {
    const ids = await ctx.drainStartupBacklog(3, ROUTINE);
    expect(wal.harness.handoffs).toHaveLength(450);
    expect(wal.harness.queuedIdsCalls).toHaveLength(10);
    const failedAt = wal.harness.queuedIdsCalls.at(-1)?.at ?? 0;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await jest.advanceTimersByTimeAsync(4_999);
      await pump();
      expect(wal.harness.queuedIdsCalls).toHaveLength(10 + attempt * 3);
      await jest.advanceTimersByTimeAsync(1);
      await pump();
      expect(wal.harness.queuedIdsCalls).toHaveLength(13 + attempt * 3);
      expect(
        events(wal.errors, 'email_outbox_wal_admission_read_failed'),
      ).toHaveLength(1);
      expect(
        events(wal.logs, 'email_outbox_wal_admission_read_recovered'),
      ).toHaveLength(0);
      expect(wal.harness.queuedIdsCalls.at(-1)?.at).toBe(
        failedAt + (attempt + 1) * 5_000,
      );
    }
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    expect(wal.harness.handoffs).toHaveLength(451);
    expect(new Set(wal.harness.handoffs)).toEqual(new Set(ids));
    expect(
      [...wal.harness.rows.values()].every(
        (row) => row.status === 'provider_accepted',
      ),
    ).toBe(true);
    expect(
      events(wal.errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(1);
    expect(
      events(wal.logs, 'email_outbox_wal_admission_read_recovered'),
    ).toHaveLength(1);
    const readsAfterRecovery = wal.harness.queuedIdsCalls.length;
    await jest.advanceTimersByTimeAsync(300_000);
    await pump();
    expect(wal.harness.queuedIdsCalls).toHaveLength(readsAfterRecovery);
    expect(wal.harness.clients).toHaveLength(1);
    // Only the connection-owned standby-status schedule remains.
    expect(jest.getTimerCount()).toBe(1);
  });

  it('ignores a successful startup read released as its connection ends', async () => {
    const gate = deferred();
    wal.harness.holdQueuedIds(gate.promise);
    await wal.harness.start();
    await pumpUntil(() => wal.harness.queuedIdsCalls.length === 1);
    const id = 'edr_00000000000000000000000001';
    wal.harness.insert(id, RESET, 0);
    wal.harness.client.terminate();
    // Release the read only once the old connection is closed and the loop is
    // in its reconnect wait, so the stale answer cannot be admitted.
    await pumpUntil(() => jest.getTimerCount() === 1);
    gate.resolve();
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    expect(wal.harness.clients).toHaveLength(1);
    expect(wal.harness.handoffs).toEqual([]);
    expect(wal.harness.client.connection.acks).toEqual([]);

    await jest.advanceTimersByTimeAsync(4_900);
    await pump();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    expect(wal.harness.clients).toHaveLength(2);
    expect(wal.harness.handoffs).toEqual([id]);
  });

  it('cancels the last-completion recovery timer at shutdown', async () => {
    await ctx.drainStartupBacklog();
    expect(wal.harness.handoffs).toHaveLength(450);
    // The last-completion recovery timer plus the heartbeat interval.
    expect(jest.getTimerCount()).toBe(2);
    await wal.harness.stop();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(300_000);
    await pump();
    expect(wal.harness.queuedIdsCalls).toHaveLength(8);
    expect(wal.harness.handoffs).toHaveLength(450);
    expect(wal.harness.clients).toHaveLength(1);
    expect(
      events(wal.logs, 'email_outbox_wal_admission_read_recovered'),
    ).toEqual([]);
  });

  it.each(['resolve', 'reject'] as const)(
    'fences an in-flight last-completion recovery read that later %ss after shutdown',
    async (outcome) => {
      const gate = await ctx.holdCompletionRecoveryRead();
      expect(wal.harness.queuedIdsCalls).toHaveLength(9);
      await wal.harness.stop();
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('old recovery read'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();
      expect(jest.getTimerCount()).toBe(0);
      expect(wal.harness.queuedIdsCalls).toHaveLength(9);
      expect(wal.harness.handoffs).toHaveLength(450);
      expect(
        events(wal.logs, 'email_outbox_wal_admission_read_recovered'),
      ).toEqual([]);
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'fences an old recovery read that %ss after replacement recovers the suffix',
    async (outcome) => {
      const gate = await ctx.holdCompletionRecoveryRead();
      expect(wal.harness.queuedIdsCalls).toHaveLength(9);
      wal.harness.client.terminate();
      await pump();
      await jest.advanceTimersByTimeAsync(5_000);
      await pump();
      await jest.advanceTimersByTimeAsync(100);
      await pump();
      expect(wal.harness.clients).toHaveLength(2);
      expect(new Set(wal.harness.handoffs)).toEqual(new Set(requestIds(451)));
      const newId = 'edr_00000000000000000000000999';
      wal.harness.insert(newId, RESET, 0);
      const readsBeforeOldResult = wal.harness.queuedIdsCalls.length;
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('old recovery read'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();
      expect(wal.harness.queuedIdsCalls).toHaveLength(readsBeforeOldResult);
      expect(wal.harness.handoffs).toHaveLength(451);
      expect(wal.harness.rows.get(newId)?.attempts).toBe(0);
      // The replacement connection keeps its own heartbeat interval.
      expect(jest.getTimerCount()).toBe(1);
      expect(
        events(wal.logs, 'email_outbox_wal_admission_read_recovered'),
      ).toEqual([]);
    },
  );
});
