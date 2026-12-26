import type { WalConnection } from './email-outbox-wal.connection';

export function reportConnectionFailure(connection: WalConnection): void {
  connection.reportFailure();
}

/** Ends the connection that owns the work; the loop reconnects in five seconds. */
export function failConnection(
  connection: WalConnection,
  owns: () => boolean,
): void {
  if (!owns()) return;
  reportConnectionFailure(connection);
  connection.close();
  void connection.service.stop().catch(() => undefined);
}

/**
 * Queues at most one standby status per connection. The safe position is read
 * when the send runs, after any completion feedback ahead of it (#2171).
 */
export function requestHeartbeat(
  connection: WalConnection,
  owns: () => boolean,
): void {
  if (!owns() || connection.heartbeatPending) return;
  connection.heartbeatPending = true;
  connection.acknowledging = connection.acknowledging.then(async () => {
    try {
      if (!owns()) return undefined;
      const lsn = connection.lastAcknowledgedLsn;
      if (lsn === undefined) return undefined;
      if (!(await connection.service.acknowledge(lsn))) {
        failConnection(connection, owns);
      }
      return undefined;
    } catch {
      failConnection(connection, owns);
      return undefined;
    } finally {
      connection.heartbeatPending = false;
    }
  });
}

/** Serialized behind heartbeats; advances the safe position only after a send. */
export async function flushCompletedFeedback(
  connection: WalConnection,
  owns: () => boolean,
): Promise<void> {
  while (connection.checkpoints[0]?.complete === true) {
    if (!owns()) return;
    const checkpoint = connection.checkpoints[0];
    if (!(await connection.service.acknowledge(checkpoint.lsn))) {
      failConnection(connection, owns);
      return;
    }
    if (!owns()) return;
    connection.lastAcknowledgedLsn = checkpoint.lsn;
    connection.checkpoints.shift();
  }
}
