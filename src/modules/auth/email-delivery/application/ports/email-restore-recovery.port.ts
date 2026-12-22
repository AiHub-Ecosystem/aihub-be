import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';

import type { EmailDeliveryCancelReason } from './email-delivery-request.types';

export interface EmailRestoreRecoveryInput {
  readonly restorePoint: Date;
  readonly fenceTime: Date;
  readonly now: Date;
  readonly apply: boolean;
  readonly discardMissingKey: boolean;
  readonly retainedKeyVersions: readonly string[];
}

export interface EmailRestoreRecoveryCancelledRow {
  readonly id: string;
  readonly kind: EmailDeliveryKind;
  readonly reason: EmailDeliveryCancelReason;
}

export interface EmailRestoreRecoveryResult {
  readonly queued: number;
  readonly leftFenced: number;
  readonly leftAccepted: number;
  readonly leftQueued: number;
  readonly blockedMissingKey: number;
  readonly missingKeyVersions: readonly string[];
  readonly cancellations: readonly EmailRestoreRecoveryCancelledRow[];
  /** True only when an apply wrote the cancellations. */
  readonly written: boolean;
  /** True when an apply found a missing payload key and wrote nothing. */
  readonly blocked: boolean;
}

export interface EmailRestoreRecoveryStore {
  recover(
    input: EmailRestoreRecoveryInput,
  ): Promise<EmailRestoreRecoveryResult>;
  close(): Promise<void>;
}
