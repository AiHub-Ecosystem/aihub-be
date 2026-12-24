import type { Logger } from '@nestjs/common';
import type { LogicalReplicationService } from 'pg-logical-replication';

import { emailOutboxFailureClass } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-outbox-failure-class';

// oxlint-disable typescript/promise-function-async -- the reconciliation catch
// handler returns stop()'s promise as-is; an async wrapper would delay it.

export interface WalCheckpoint {
  readonly lsn: string;
  remaining: number;
  complete: boolean;
}

/**
 * Checkpoints, request associations, and the safe acknowledgement position
 * belong to one replication connection. When it ends they are discarded, so a
 * late read or acknowledgement cannot touch its replacement (#2220).
 */
export class WalConnection {
  readonly checkpoints: WalCheckpoint[] = [];
  readonly requestCheckpoints = new Map<string, WalCheckpoint[]>();
  reconciliationPending = false;
  lastAcknowledgedLsn: string | undefined;
  acknowledging: Promise<void> = Promise.resolve();
  connectionFailureReported = false;
  /** One standby-status send is queued or in flight; ticks coalesce into it. */
  heartbeatPending = false;
  private readonly failedAdmissionReads = new Set<string>();
  reconciliationRetryTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  closed = false;

  constructor(
    readonly service: LogicalReplicationService,
    private readonly logger: Logger,
    private readonly onFailure: () => void,
  ) {}

  reportFailure(): void {
    if (this.connectionFailureReported) return;
    this.connectionFailureReported = true;
    this.onFailure();
  }

  get admissionReadFailed(): boolean {
    return this.failedAdmissionReads.size > 0;
  }

  reportReadFailed(error: unknown, kinds: readonly string[]): void {
    const alreadyFailed = this.admissionReadFailed;
    this.failedAdmissionReads.add(kinds.join('\0'));
    if (alreadyFailed) return;
    this.logger.error({
      event: 'email_outbox_wal_admission_read_failed',
      failure_class: emailOutboxFailureClass(error),
    });
  }

  reportReadRecovered(kinds: readonly string[]): void {
    if (
      !this.failedAdmissionReads.delete(kinds.join('\0')) ||
      this.admissionReadFailed
    )
      return;
    this.logger.log({ event: 'email_outbox_wal_admission_read_recovered' });
  }

  /**
   * Owned by this connection, so it stops with the socket even when a data
   * handler or startup reconciliation is still waiting (#2171).
   */
  startHeartbeat(intervalMs: number, beat: () => void): void {
    if (this.closed || this.heartbeatTimer !== undefined) return;
    this.heartbeatTimer = setInterval(beat, intervalMs);
    this.heartbeatTimer.unref();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconciliationRetryTimer);
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  retryReconciliation(
    delayMs: number,
    reconcile: () => Promise<void>,
    owns: () => boolean,
  ): void {
    if (!owns() || this.reconciliationRetryTimer !== undefined) return;
    this.reconciliationRetryTimer = setTimeout(() => {
      if (!owns()) return;
      void reconcile()
        .catch(() => {
          if (owns()) return this.service.stop();
          return undefined;
        })
        .finally(() => {
          this.reconciliationRetryTimer = undefined;
          if (this.admissionReadFailed) {
            this.retryReconciliation(delayMs, reconcile, owns);
          }
        });
    }, delayMs);
  }
}
