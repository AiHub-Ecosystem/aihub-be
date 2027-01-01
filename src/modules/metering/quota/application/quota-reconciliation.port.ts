export type {
  QuotaCounterOverwritePort,
  QuotaCounterOverwriteRequest,
  QuotaCounterReadRequest,
} from '@/modules/metering/quota/application/quota-counter.port';

export class InvalidQuotaReconciliationCounterError extends Error {
  readonly code = 'QUOTA_RECONCILIATION_COUNTER_INVALID';

  constructor() {
    super('Redis quota counter value is invalid');
    this.name = InvalidQuotaReconciliationCounterError.name;
  }
}

export class QuotaReconciliationCounterUnavailableError extends Error {
  readonly code = 'QUOTA_RECONCILIATION_COUNTER_UNAVAILABLE';

  constructor() {
    super('Redis quota counter is unavailable');
    this.name = QuotaReconciliationCounterUnavailableError.name;
  }
}

export interface QuotaReconciliationTarget {
  readonly month: string;
  readonly from: Date;
  readonly to: Date;
}

export interface QuotaOrganizationSnapshot {
  readonly organizationId: string;
  readonly monthlyRequestQuota: number | null;
  readonly billableRequestCount: number;
}

export interface QuotaReconciliationSnapshotPort {
  list(
    target: QuotaReconciliationTarget,
  ): Promise<readonly QuotaOrganizationSnapshot[]>;
}
