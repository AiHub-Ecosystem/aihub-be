import type {
  QuotaCounterOverwritePort,
  QuotaCounterOverwriteRequest,
  QuotaCounterReadRequest,
  QuotaOrganizationSnapshot,
  QuotaReconciliationSnapshotPort,
  QuotaReconciliationTarget,
} from '@/modules/metering/quota/application/quota-reconciliation.port';

export class FakeSnapshotPort implements QuotaReconciliationSnapshotPort {
  readonly targets: QuotaReconciliationTarget[] = [];

  constructor(
    private readonly snapshots: readonly QuotaOrganizationSnapshot[],
  ) {}

  async list(
    target: QuotaReconciliationTarget,
  ): Promise<readonly QuotaOrganizationSnapshot[]> {
    this.targets.push(target);
    return this.snapshots;
  }
}

export class FakeCounter implements QuotaCounterOverwritePort {
  readonly values = new Map<string, number>();
  readonly writes: QuotaCounterOverwriteRequest[] = [];
  failOrganizationId: string | undefined;

  async read(request: QuotaCounterReadRequest): Promise<number> {
    return this.values.get(`${request.organizationId}:${request.month}`) ?? 0;
  }

  async overwrite(request: QuotaCounterOverwriteRequest): Promise<void> {
    if (request.organizationId === this.failOrganizationId) {
      throw new Error('redis down');
    }
    this.writes.push(request);
    this.values.set(
      `${request.organizationId}:${request.month}`,
      request.count,
    );
  }
}

export const currentMonth = new Date('2026-09-16T21:00:00.000Z');
export const now = (): Date => new Date(currentMonth.getTime());
