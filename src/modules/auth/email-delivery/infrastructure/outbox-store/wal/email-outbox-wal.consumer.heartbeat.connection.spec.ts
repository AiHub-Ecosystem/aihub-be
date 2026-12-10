import { LogicalReplicationService } from 'pg-logical-replication';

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

  async function deliverWithFailingAcknowledge(
    mode: 'false' | 'throw',
  ): Promise<void> {
    const acknowledge = jest.spyOn(
      LogicalReplicationService.prototype,
      'acknowledge',
    );
    if (mode === 'false') acknowledge.mockResolvedValueOnce(false);
    else acknowledge.mockRejectedValueOnce(new Error('standby write failed'));
    ctx.harness.deliver('0/00000100', '0/00000100', [
      { id: 'edr_00000000000000000000000001', kind: ROUTINE },
    ]);
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(
      () =>
        events(ctx.errors, 'email_outbox_wal_connection_failed').length === 1,
    );

    acknowledge.mockRestore();
    await ctx.reconnect();
    expect(ctx.harness.clients).toHaveLength(2);
  }

  it('ends the connection when a heartbeat send returns false', async () => {
    const acknowledge = jest
      .spyOn(LogicalReplicationService.prototype, 'acknowledge')
      .mockResolvedValue(false);
    try {
      await ctx.harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(
        events(ctx.errors, 'email_outbox_wal_connection_failed'),
      ).toHaveLength(1);
      await ctx.reconnect();
      expect(ctx.harness.clients).toHaveLength(2);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('ends the connection when a heartbeat send throws', async () => {
    await ctx.harness.start();
    ctx.harness.ackThrows = 1;
    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(
      events(ctx.errors, 'email_outbox_wal_connection_failed'),
    ).toHaveLength(1);

    await ctx.reconnect();
    expect(ctx.harness.clients).toHaveLength(2);
  });

  it('ends the connection when completion feedback returns false', async () => {
    await ctx.harness.start();
    await deliverWithFailingAcknowledge('false');
  });

  it('cleans up heartbeat work when subscription fails', async () => {
    ctx.harness.rejectSubscription = true;
    ctx.harness.begin();
    await pumpUntil(
      () =>
        ctx.harness.senderTimeoutReads === 1 &&
        ctx.harness.confirmedLsnReads === 1,
    );
    await pump();
    expect(
      events(ctx.errors, 'email_outbox_wal_connection_failed'),
    ).toHaveLength(1);
    expect(ctx.harness.clients[0]?.started).toBe(false);
    expect(jest.getTimerCount()).toBe(1);

    await ctx.reconnect();
    await pumpUntil(
      () => ctx.harness.clients.length === 2 && ctx.harness.client.started,
    );
    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(ctx.harness.clients[1]?.connection.acks).toEqual([ACKED_LSN]);
  });

  it('stops the schedule at shutdown and never sends afterwards', async () => {
    await ctx.harness.start();
    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(ctx.harness.client.connection.acks).toEqual([ACKED_LSN]);

    await ctx.harness.stop();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    expect(ctx.harness.clients[0]?.connection.acks).toEqual([ACKED_LSN]);
  });

  it('fences a heartbeat sent by a superseded connection', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await ctx.harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      ctx.harness.client.terminate();
      await ctx.reconnect();
      await pumpUntil(() => ctx.harness.clients.length === 2);
      gate.resolve();
      await pump();

      expect(ctx.harness.clients[0]?.connection.acks).toEqual([]);
      expect(ctx.harness.confirmedLsn).toBe(CONFIRMED_LSN);
      expect(ctx.harness.clients).toHaveLength(2);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('ends the connection when completion feedback rejects', async () => {
    await ctx.harness.start();
    await deliverWithFailingAcknowledge('throw');
  });

  it('sends a queued heartbeat at the safe position completion just advanced', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise, true);
    try {
      await ctx.harness.start();
      const id = 'edr_00000000000000000000000001';
      ctx.harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
      await jest.advanceTimersByTimeAsync(100);
      await pumpUntil(() => acknowledge.mock.calls.length === 1);

      // The timer tick queues behind the held completion feedback.
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      gate.resolve();
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(2);
      expect(acknowledge.mock.calls[1]?.[0]).toBe(
        acknowledge.mock.calls[0]?.[0],
      );
      expect(acknowledge.mock.calls[1]?.[0]).not.toBe(ACKED_LSN);
      expect(ctx.harness.client.connection.acks).toEqual(['0/100', '0/100']);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('coalesces requested keepalives with timer ticks into one send', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await ctx.harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      ctx.harness.client.heartbeat('0/00000200');
      ctx.harness.client.heartbeat('0/00000201');
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      gate.resolve();
      await pump();
      // The requested keepalives coalesce into the send already in flight.
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(new Set(ctx.harness.client.connection.acks)).toEqual(
        new Set([ACKED_LSN]),
      );
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(2);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('fences completion feedback rejected after its connection was replaced', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await ctx.harness.start();
      const id = 'edr_00000000000000000000000001';
      ctx.harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
      await jest.advanceTimersByTimeAsync(500);
      await pumpUntil(() => acknowledge.mock.calls.length === 1);

      ctx.harness.client.terminate();
      await ctx.reconnect();
      await pumpUntil(() => ctx.harness.clients.length === 2);
      acknowledge.mockRestore();
      gate.reject(new Error('old completion rejected'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();

      expect(ctx.harness.clients).toHaveLength(2);
      expect(ctx.harness.clients[0]?.connection.acks).toEqual([]);
      expect(
        events(ctx.errors, 'email_outbox_wal_connection_failed'),
      ).toHaveLength(1);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('fences a heartbeat rejected after shutdown', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await ctx.harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      await ctx.harness.stop();
      acknowledge.mockRestore();
      gate.reject(new Error('late heartbeat rejected'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();

      expect(ctx.harness.clients).toHaveLength(1);
      expect(ctx.harness.clients[0]?.connection.acks).toEqual([]);
    } finally {
      acknowledge.mockRestore();
    }
  });
});
