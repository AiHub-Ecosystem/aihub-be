import { Logger } from '@nestjs/common';
import { LogicalReplicationService } from 'pg-logical-replication';

import {
  events,
  WalHarness,
  deferred,
  installFakeReplicationTransport,
  pump,
  pumpUntil,
} from '../../../../../../../test/support/auth/email-wal-consumer.spec-support';

const ROUTINE = 'organization_invite_email';
const CONFIRMED_LSN = '0/0000000A';
/** The wire form the fake connection records for CONFIRMED_LSN. */
const ACKED_LSN = '0/A';

type Acknowledge = typeof LogicalReplicationService.prototype.acknowledge;

/** Holds acknowledgements until `gate` settles, then sends them for real. */
function holdAcknowledgements(gate: Promise<void>, onlyFirst = false) {
  const realAcknowledge = Object.getOwnPropertyDescriptor(
    LogicalReplicationService.prototype,
    'acknowledge',
  )?.value as Acknowledge;
  let held = false;
  return jest
    .spyOn(LogicalReplicationService.prototype, 'acknowledge')
    .mockImplementation(function (
      this: LogicalReplicationService,
      lsn: string,
      ping?: boolean,
    ) {
      if (onlyFirst && held) return realAcknowledge.call(this, lsn, ping);
      held = true;
      return gate.then(() => realAcknowledge.call(this, lsn, ping));
    });
}

describe('email outbox WAL standby-status heartbeat', () => {
  let restoreTransport: () => void;
  let errors: { mock: { calls: unknown[][] } } & { mockRestore: () => void };
  let harness: WalHarness;

  beforeAll(() => {
    restoreTransport = installFakeReplicationTransport();
  });

  afterAll(() => {
    restoreTransport();
  });

  beforeEach(() => {
    jest.useFakeTimers();
    harness = new WalHarness();
    errors = jest.spyOn(Logger.prototype, 'error');
    harness.senderTimeoutMs = 6_000;
  });

  afterEach(async () => {
    // A connection waiting to reconnect holds a five-second timer; release it
    // so shutdown can finish without one.
    const stopping = harness.stop().catch(() => undefined);
    await jest.advanceTimersByTimeAsync(5_000);
    await stopping;
    jest.useRealTimers();
    errors.mockRestore();
  });

  async function reconnect(): Promise<void> {
    await jest.advanceTimersByTimeAsync(5_000);
    await pump();
  }

  it('sends the safe position while startup reconciliation is blocked', async () => {
    const gate = deferred();
    harness.holdQueuedIds(gate.promise);
    await harness.start();
    expect(harness.queuedIdsCalls).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(harness.client.connection.acks).toEqual([ACKED_LSN]);
    expect(harness.confirmedLsn).toBe(ACKED_LSN);

    gate.resolve();
    await pump();
  });

  it('keeps beating at the safe position while a data handler is blocked', async () => {
    harness.held = true;
    await harness.start();
    const id = 'edr_00000000000000000000000001';
    harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
    await pumpUntil(() => harness.kindsReads >= 1);

    await jest.advanceTimersByTimeAsync(4_000);
    await pump();
    expect(new Set(harness.client.connection.acks)).toEqual(
      new Set([ACKED_LSN]),
    );
    // Receiving later WAL does not make its position safe to advertise.
    expect(harness.client.connection.acks).not.toContain('0/100');

    harness.held = false;
    await jest.advanceTimersByTimeAsync(60_000);
    await pumpUntil(() => harness.client.connection.acks.includes('0/100'));
    expect(harness.client.connection.acks).toContain('0/100');
  });

  it('keeps one heartbeat queued or in flight per connection', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await harness.start();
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
      harness.senderTimeoutMs = timeout;
      await harness.start();
      await jest.advanceTimersByTimeAsync(period - 1);
      await pump();
      expect(harness.client.connection.acks).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await pump();
      expect(harness.client.connection.acks).toEqual([ACKED_LSN]);
    },
  );

  it.each([
    ['a sender timeout below three seconds', 2_500],
    ['an unreadable sender timeout', Number.NaN],
  ])('does not stream on %s and reconnects', async (_name, timeout) => {
    harness.senderTimeoutMs = timeout;
    harness.begin();
    await pumpUntil(() => harness.senderTimeoutReads === 1);
    await pump();
    expect(harness.clients[0]?.started).toBe(false);
    expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
      1,
    );
    await pumpUntil(() => jest.getTimerCount() === 1);

    await reconnect();
    // The replacement connection reads the timeout again on its own socket.
    expect(harness.senderTimeoutReads).toBe(2);
    expect(harness.clients).toHaveLength(2);
    expect(harness.clients[1]?.started).toBe(false);
  });

  it('does not stream when the sender timeout read rejects', async () => {
    harness.senderTimeoutError = new Error('pg_settings unavailable');
    harness.begin();
    await pumpUntil(() => harness.senderTimeoutReads === 1);
    await pump();
    expect(harness.clients[0]?.started).toBe(false);
    // The safe seed is read before the subscription that reads the timeout.
    expect(harness.confirmedLsnReads).toBe(1);
    expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
      1,
    );

    await reconnect();
    expect(harness.senderTimeoutReads).toBe(2);
  });

  it('does not stream when the confirmed flush read rejects', async () => {
    harness.confirmedLsnError = new Error('slot read unavailable');
    harness.begin();
    await pumpUntil(() => harness.confirmedLsnReads === 1);
    await pump();
    expect(harness.clients).toHaveLength(0);
    expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
      1,
    );

    await reconnect();
    await pumpUntil(
      () => harness.clients.length === 1 && harness.client.started,
    );
  });

  it.each([
    ['absent', null],
    ['invalid', 'not-an-lsn'],
  ])(
    'does not fall back when the confirmed flush position is %s',
    async (_name, lsn) => {
      harness.confirmedLsn = lsn;
      harness.begin();
      await pumpUntil(() => harness.confirmedLsnReads === 1);
      await pump();
      expect(harness.clients).toHaveLength(0);
      expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
        1,
      );

      harness.confirmedLsn = CONFIRMED_LSN;
      await reconnect();
      await pumpUntil(
        () => harness.clients.length === 1 && harness.client.started,
      );
      expect(harness.clients[0]?.connection.acks).toEqual([]);
    },
  );

  it('ends the connection when a heartbeat send returns false', async () => {
    const acknowledge = jest
      .spyOn(LogicalReplicationService.prototype, 'acknowledge')
      .mockResolvedValue(false);
    try {
      await harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
        1,
      );
      await reconnect();
      expect(harness.clients).toHaveLength(2);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('ends the connection when a heartbeat send throws', async () => {
    await harness.start();
    harness.ackThrows = 1;
    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
      1,
    );

    await reconnect();
    expect(harness.clients).toHaveLength(2);
  });

  it('ends the connection when completion feedback returns false', async () => {
    await harness.start();
    const id = 'edr_00000000000000000000000001';
    const acknowledge = jest.spyOn(
      LogicalReplicationService.prototype,
      'acknowledge',
    );
    acknowledge.mockResolvedValueOnce(false);
    harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(
      () => events(errors, 'email_outbox_wal_connection_failed').length === 1,
    );

    acknowledge.mockRestore();
    await reconnect();
    expect(harness.clients).toHaveLength(2);
  });

  it('cleans up heartbeat work when subscription fails', async () => {
    harness.rejectSubscription = true;
    harness.begin();
    await pumpUntil(
      () => harness.senderTimeoutReads === 1 && harness.confirmedLsnReads === 1,
    );
    await pump();
    expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
      1,
    );
    expect(harness.clients[0]?.started).toBe(false);
    expect(jest.getTimerCount()).toBe(1);

    await reconnect();
    await pumpUntil(
      () => harness.clients.length === 2 && harness.client.started,
    );
    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(harness.clients[1]?.connection.acks).toEqual([ACKED_LSN]);
  });

  it('stops the schedule at shutdown and never sends afterwards', async () => {
    await harness.start();
    await jest.advanceTimersByTimeAsync(2_000);
    await pump();
    expect(harness.client.connection.acks).toEqual([ACKED_LSN]);

    await harness.stop();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    expect(harness.clients[0]?.connection.acks).toEqual([ACKED_LSN]);
  });

  it('fences a heartbeat sent by a superseded connection', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      harness.client.terminate();
      await reconnect();
      await pumpUntil(() => harness.clients.length === 2);
      gate.resolve();
      await pump();

      expect(harness.clients[0]?.connection.acks).toEqual([]);
      expect(harness.confirmedLsn).toBe(CONFIRMED_LSN);
      expect(harness.clients).toHaveLength(2);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('ends the connection when completion feedback rejects', async () => {
    await harness.start();
    const id = 'edr_00000000000000000000000001';
    const acknowledge = jest.spyOn(
      LogicalReplicationService.prototype,
      'acknowledge',
    );
    acknowledge.mockRejectedValueOnce(new Error('standby write failed'));
    harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(
      () => events(errors, 'email_outbox_wal_connection_failed').length === 1,
    );

    acknowledge.mockRestore();
    await reconnect();
    expect(harness.clients).toHaveLength(2);
  });

  it('sends a queued heartbeat at the safe position completion just advanced', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise, true);
    try {
      await harness.start();
      const id = 'edr_00000000000000000000000001';
      harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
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
      expect(harness.client.connection.acks).toEqual(['0/100', '0/100']);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('coalesces requested keepalives with timer ticks into one send', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      harness.client.heartbeat('0/00000200');
      harness.client.heartbeat('0/00000201');
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      gate.resolve();
      await pump();
      // The requested keepalives coalesce into the send already in flight.
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(new Set(harness.client.connection.acks)).toEqual(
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
      await harness.start();
      const id = 'edr_00000000000000000000000001';
      harness.deliver('0/00000100', '0/00000100', [{ id, kind: ROUTINE }]);
      await jest.advanceTimersByTimeAsync(500);
      await pumpUntil(() => acknowledge.mock.calls.length === 1);

      harness.client.terminate();
      await reconnect();
      await pumpUntil(() => harness.clients.length === 2);
      acknowledge.mockRestore();
      gate.reject(new Error('old completion rejected'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();

      expect(harness.clients).toHaveLength(2);
      expect(harness.clients[0]?.connection.acks).toEqual([]);
      expect(events(errors, 'email_outbox_wal_connection_failed')).toHaveLength(
        1,
      );
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('fences a heartbeat rejected after shutdown', async () => {
    const gate = deferred();
    const acknowledge = holdAcknowledgements(gate.promise);
    try {
      await harness.start();
      await jest.advanceTimersByTimeAsync(2_000);
      await pump();
      expect(acknowledge).toHaveBeenCalledTimes(1);

      await harness.stop();
      acknowledge.mockRestore();
      gate.reject(new Error('late heartbeat rejected'));
      await pump();
      await jest.advanceTimersByTimeAsync(300_000);
      await pump();

      expect(harness.clients).toHaveLength(1);
      expect(harness.clients[0]?.connection.acks).toEqual([]);
    } finally {
      acknowledge.mockRestore();
    }
  });
});
