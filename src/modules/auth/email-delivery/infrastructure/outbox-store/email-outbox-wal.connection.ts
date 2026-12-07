import type { Logger } from '@nestjs/common';
import type { LogicalReplicationService } from 'pg-logical-replication';

import { emailOutboxFailureClass } from '@/modules/auth/email-delivery/infrastructure/email-outbox-poller.scheduler';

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
  private readonly failedAdmissionReads = new Set<string>();
  reconciliationRetryTimer: NodeJS.Timeout | undefined;
  closed = false;

  constructor(
    readonly service: LogicalReplicationService,
    private readonly logger: Logger,
  ) {}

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

  close(): void {
    this.closed = true;
    clearTimeout(this.reconciliationRetryTimer);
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
