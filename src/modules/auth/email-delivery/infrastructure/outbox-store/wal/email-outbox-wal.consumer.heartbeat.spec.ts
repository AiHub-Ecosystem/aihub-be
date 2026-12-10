import {
  events,
  ACKED_LSN,
  CONFIRMED_LSN,
  HeartbeatTestContext,
  ROUTINE,
  deferred,
  holdAcknowledgements,
  pump,
  pumpUntil,
  registerHeartbeatLifecycle,
} from '../../../../../../../test/support/auth/email-outbox-wal.consumer.heartbeat.spec-support';

describe('email outbox WAL standby-status heartbeat', () => {
  const ctx = new HeartbeatTestContext();
  registerHeartbeatLifecycle(ctx);

  it('sends the safe position while startup reconciliation is blocked', async () => {
    const gate = deferred();
    ctx.harness.holdQueuedIds(gate.promise);
    await ctx.harness.start();
    expect(ctx.harness.queuedIdsCalls).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(ctx.harness.client.connection.acks).toEqual([ACKED_LSN]);
    expect(ctx.harness.confirmedLsn).toBe(ACKED_LSN);

    gate.resolve();
    await pump();
  });

  it('keeps beating at the safe position while a data handler is blocked', async () => {
    ctx.harness.held = true;
    await ctx.harness.start();
    const id = 'edr_00000000000000000000000001';
    ctx.harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
    await pumpUntil(() => ctx.harness.kindsReads >= 1);

    await jest.advanceTimersByTimeAsync(4_000);
    await pump();
    expect(new Set(ctx.harness.client.connection.acks)).toEqual(
      new Set([ACKED_LSN]),
    );
    // Receiving later WAL does not make its position safe to advertise.
    expect(ctx.harness.client.connection.acks).not.toContain('0/100');

    ctx.harness.held = false;
    await jest.advanceTimersByTimeAsync(60_000);
    await pumpUntil(() => ctx.harness.client.connection.acks.includes('0/100'));
    expect(ctx.harness.client.connection.acks).toContain('0/100');
  });

  it('keeps one heartbeat queued or in flight per connection', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await ctx.harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      // Ten further ticks coalesce into the heartbeat already in flight.
      await jest.advanceTimersByTimeAsync(20_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      gate.resolve();
      await pump();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(2);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it.each([
    [6_000, 2_000],
    [60_000, 10_000],
    [0, 10_000],
  ])(
    'beats every %i ms of sender timeout after %i ms',
    async (timeout, period) => {
      ctx.harness.senderTimeoutMs = timeout;
      await ctx.harness.start();
      await jest.advanceTimersByTimeAsync(period - 1);
      await pump();
      expect(ctx.harness.client.connection.acks).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await pump();
      expect(ctx.harness.client.connection.acks).toEqual([ACKED_LSN]);
    },
  );

  it.each([
    ['a sender timeout below three seconds', 2_500],
    ['an unreadable sender timeout', Number.NaN],
  ])('does not stream on %s and reconnects', async (_name, timeout) => {
    ctx.harness.senderTimeoutMs = timeout;
    ctx.harness.begin();
    await pumpUntil(() => ctx.harness.senderTimeoutReads === 1);
    await pump();
    expect(ctx.harness.clients[0]?.started).toBe(false);
    expect(
      events(ctx.errors, 'email_outbox_wal_connection_failed'),
    ).toHaveLength(1);
    await pumpUntil(() => jest.getTimerCount() === 1);

    await ctx.reconnect();
    // The replacement connection reads the timeout again on its own socket.
    expect(ctx.harness.senderTimeoutReads).toBe(2);
    expect(ctx.harness.clients).toHaveLength(2);
    expect(ctx.harness.clients[1]?.started).toBe(false);
  });

  it('does not stream when the sender timeout read rejects', async () => {
    ctx.harness.senderTimeoutError = new Error('pg_settings unavailable');
    ctx.harness.begin();
    await pumpUntil(() => ctx.harness.senderTimeoutReads === 1);
    await pump();
    expect(ctx.harness.clients[0]?.started).toBe(false);
    // The safe seed is read before the subscription that reads the timeout.
    expect(ctx.harness.confirmedLsnReads).toBe(1);
    expect(
      events(ctx.errors, 'email_outbox_wal_connection_failed'),
    ).toHaveLength(1);

    await ctx.reconnect();
    expect(ctx.harness.senderTimeoutReads).toBe(2);
  });

  it('does not stream when the confirmed flush read rejects', async () => {
    ctx.harness.confirmedLsnError = new Error('slot read unavailable');
    ctx.harness.begin();
    await pumpUntil(() => ctx.harness.confirmedLsnReads === 1);
    await pump();
    expect(ctx.harness.clients).toHaveLength(0);
    expect(
      events(ctx.errors, 'email_outbox_wal_connection_failed'),
    ).toHaveLength(1);

    await ctx.reconnect();
    await pumpUntil(
      () => ctx.harness.clients.length === 1 && ctx.harness.client.started,
    );
  });

  it.each([
    ['absent', null],
    ['invalid', 'not-an-lsn'],
  ])(
    'does not fall back when the confirmed flush position is %s',
    async (_name, lsn) => {
      ctx.harness.confirmedLsn = lsn;
      ctx.harness.begin();
      await pumpUntil(() => ctx.harness.confirmedLsnReads === 1);
      await pump();
      expect(ctx.harness.clients).toHaveLength(0);
      expect(
        events(ctx.errors, 'email_outbox_wal_connection_failed'),
      ).toHaveLength(1);

      ctx.harness.confirmedLsn = CONFIRMED_LSN;
      await ctx.reconnect();
      await pumpUntil(
        () => ctx.harness.clients.length === 1 && ctx.harness.client.started,
      );
      expect(ctx.harness.clients[0]?.connection.acks).toEqual([]);
    },
  );
});
