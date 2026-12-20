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
    return (await this.readNullable(request)) ?? 0;
  }

  /** A missing key is `null`, so a spec can tell it from a stored zero. */
  async readNullable(request: QuotaCounterReadRequest): Promise<number | null> {
    return (
      this.values.get(`${request.organizationId}:${request.month}`) ?? null
    );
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

  /** Mirrors the store's compare-and-set: never lowers a higher value. */
  async raiseOnly(
    request: QuotaCounterOverwriteRequest,
  ): Promise<'raised' | 'preserved'> {
    const key = `${request.organizationId}:${request.month}`;
    const current = this.values.get(key);
    if (current !== undefined && current > request.count) return 'preserved';
    await this.overwrite(request);
    return 'raised';
  }
}

export const currentMonth = new Date('2026-09-16T21:00:00.000Z');
export const now = (): Date => new Date(currentMonth.getTime());
