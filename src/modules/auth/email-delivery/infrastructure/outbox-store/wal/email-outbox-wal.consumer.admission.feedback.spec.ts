import { LogicalReplicationService } from 'pg-logical-replication';

import {
  events,
  NOTICE,
  ROUTINE,
  coalescedAcks,
  deferred,
  pump,
  pumpUntil,
  registerWalAdmissionLifecycle,
  requestIds,
} from '../../../../../../../test/support/auth/email-wal-consumer.spec-support';

describe('email outbox WAL admission recovery', () => {
  const wal = registerWalAdmissionLifecycle();
  it('holds feedback at an unfinished commit while a later commit settles', async () => {
    await wal.harness.start();
    const early = 'edr_00000000000000000000000001';
    const late = 'edr_00000000000000000000000002';
    wal.harness.retryLater(early);
    wal.harness.deliver('0/00000100', '0/00000100', [
      { id: early, kind: NOTICE },
    ]);
    if (wal.harness.rows.get(early) !== undefined) {
      wal.harness.rows.get(early)!.attempts = 0;
    }
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(() => wal.harness.rows.get(early)?.attempts === 1);
    wal.harness.deliver('0/00000200', '0/00000200', [
      { id: late, kind: NOTICE },
    ]);
    await jest.advanceTimersByTimeAsync(100);
    await pumpUntil(
      () => wal.harness.rows.get(late)?.status === 'provider_accepted',
    );

    expect(wal.harness.rows.get(early)?.status).toBe('queued');
    expect(wal.harness.client.connection.acks).toEqual([]);

    wal.harness.client.heartbeat('0/00000400');
    await pump();
    expect(wal.harness.client.connection.acks).toEqual(['0/A']);
    expect(wal.harness.confirmedLsn).toBe('0/A');

    wal.harness.settle(early);
    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(
      () => wal.harness.rows.get(early)?.status === 'provider_accepted',
    );
    expect(coalescedAcks(wal.harness.client.connection.acks)).toEqual([
      '0/A',
      '0/100',
      '0/200',
    ]);
    expect(wal.harness.confirmedLsn).toBe('0/200');
  });

  it('recovers a partially admitted 453-request commit on a replacement connection', async () => {
    wal.harness.heldKinds.add(ROUTINE);
    await wal.harness.start();
    await pumpUntil(() => wal.harness.queuedIdsCalls.length >= 3);
    const ids = requestIds(453);
    const gate = deferred();
    wal.harness.holdQueuedIds(gate.promise);
    wal.harness.deliver(
      '0/00000100',
      '0/00000200',
      ids.map((id) => ({ id, kind: ROUTINE })),
    );
    for (const id of ids) {
      const row = wal.harness.rows.get(id);
      if (row !== undefined) row.attempts = 0;
    }
    await pumpUntil(() => wal.harness.queuedIdsCalls.length >= 4);
    expect(
      ids
        .slice(450)
        .every((id) => wal.harness.rows.get(id)?.status === 'queued'),
    ).toBe(true);

    wal.harness.client.terminate();
    await pump();
    await jest.advanceTimersByTimeAsync(5_000);
    await pumpUntil(() => wal.harness.clients.length === 2);
    wal.harness.client.deliver('0/00000100', '0/00000200', ids);

    // The old admission read rejects only after the replacement starts.
    gate.reject(new Error('old read rejected'));
    await pump();
    expect(wal.harness.clients[0]?.connection.acks).toEqual([]);
    expect(wal.harness.confirmedLsn).toBe('0/0000000A');
    expect(
      events(wal.errors, 'email_outbox_wal_admission_read_failed'),
    ).toHaveLength(0);

    wal.harness.heldKinds.delete(ROUTINE);
    await jest.advanceTimersByTimeAsync(60_000);
    await pump();
    await jest.advanceTimersByTimeAsync(500);
    await pumpUntil(
      () =>
        [...wal.harness.rows.values()].filter(
          (row) => row.status === 'provider_accepted',
        ).length === 453,
    );
    expect(wal.harness.clients).toHaveLength(2);
    expect(
      coalescedAcks(wal.harness.clients[1]?.connection.acks ?? []),
    ).toEqual(['0/200']);
    expect(wal.harness.confirmedLsn).toBe('0/200');
    expect(wal.harness.handoffs).toHaveLength(453);
    expect(new Set(wal.harness.handoffs).size).toBe(453);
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
      await wal.harness.start();
      const first = 'edr_00000000000000000000000001';
      const second = 'edr_00000000000000000000000002';
      const held = deferred();
      gate = held.promise;
      wal.harness.deliver('0/00000100', '0/00000100', [
        { id: first, kind: NOTICE },
      ]);
      await jest.advanceTimersByTimeAsync(100);
      await pumpUntil(
        () => wal.harness.rows.get(first)?.status === 'provider_accepted',
      );
      // The first completion's ACK is held; the second completion's ACK is
      // queued behind it on the old connection.
      wal.harness.deliver('0/00000200', '0/00000200', [
        { id: second, kind: NOTICE },
      ]);
      await jest.advanceTimersByTimeAsync(100);
      await pumpUntil(
        () => wal.harness.rows.get(second)?.status === 'provider_accepted',
      );

      wal.harness.client.terminate();
      await pump();
      await jest.advanceTimersByTimeAsync(5_000);
      await pumpUntil(() => wal.harness.clients.length === 2);
      wal.harness.client.deliver('0/00000100', '0/00000100', [first]);
      wal.harness.client.deliver('0/00000200', '0/00000200', [second]);
      held.resolve();
      await pump();

      expect(wal.harness.clients[0]?.connection.acks).toEqual([]);
      expect(wal.harness.confirmedLsn).toBe('0/0000000A');

      await jest.advanceTimersByTimeAsync(100);
      await pumpUntil(() => wal.harness.confirmedLsn === '0/200');
      expect(wal.harness.clients[1]?.connection.acks).toEqual([
        '0/100',
        '0/200',
      ]);
      expect(wal.harness.handoffs).toEqual([first, second]);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it('stops connection-owned admission when shutdown begins during a read', async () => {
    wal.harness.held = true;
    const backlog = requestIds(450);
    for (const id of backlog) wal.harness.insert(id, ROUTINE);
    await wal.harness.start();
    await jest.advanceTimersByTimeAsync(100);
    await pump();
    const blockedRead = deferred();
    wal.harness.holdQueuedIds(blockedRead.promise);
    const blocked = 'edr_00000000000000000000000451';
    wal.harness.deliver('0/00000100', '0/00000150', [
      { id: blocked, kind: ROUTINE },
    ]);
    await pumpUntil(() => wal.harness.queuedIdsCalls.length >= 4);

    const shutdown = wal.harness.consumer?.onApplicationShutdown();
    blockedRead.resolve();
    await jest.advanceTimersByTimeAsync(5_000);
    await shutdown;

    expect(wal.harness.clients).toHaveLength(1);
    expect(wal.harness.rows.get(blocked)?.status).toBe('queued');
    expect(
      events(wal.logs, 'email_outbox_wal_admission_read_recovered'),
    ).toHaveLength(0);
  });
});
