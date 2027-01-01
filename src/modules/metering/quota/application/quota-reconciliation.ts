import { isUsableCount } from '@/common/counts/is-usable-count';
import { isRecord } from '@/common/is-record';
import {
  parseQuotaMonth,
  quotaPeriod,
} from '@/modules/metering/public/quota-counter';
import type { QuotaCounterRestorePort } from './quota-counter.port';
import {
  InvalidQuotaReconciliationCounterError,
  type QuotaCounterOverwritePort,
  type QuotaOrganizationSnapshot,
  QuotaReconciliationCounterUnavailableError,
  type QuotaReconciliationSnapshotPort,
  type QuotaReconciliationTarget,
} from './quota-reconciliation.port';

export interface QuotaReconciledResult {
  readonly organizationId: string;
  readonly month: string;
  readonly billableCount: number;
  readonly quota: number;
  readonly overQuota: boolean;
  readonly excess: number;
}

export interface QuotaReconciliationSummary {
  readonly reconciled: number;
  readonly overQuota: number;
  readonly driftedOrganizations: number;
  readonly driftRequests: number;
  readonly failed: number;
}

export type QuotaReconciliationEvent =
  | { readonly type: 'reconciled'; readonly result: QuotaReconciledResult }
  | { readonly type: 'preview'; readonly result: QuotaReconciledResult }
  | {
      readonly type: 'never_lower';
      readonly organizationId: string;
      readonly month: string;
      readonly postgresCount: number;
      readonly redisCount: number | null;
      /** `preserved` kept a higher surviving counter; `raised` wrote the durable count. */
      readonly outcome: 'preserved' | 'raised';
    }
  | {
      readonly type: 'drift_corrected';
      readonly organizationId: string;
      readonly month: string;
      readonly postgresCount: number;
      readonly redisCount: number | null;
      readonly redisCountInvalid?: true;
      readonly driftRequests: number | null;
      readonly thresholdRequests: number;
    }
  | {
      readonly type: 'drift_preview';
      readonly organizationId: string;
      readonly month: string;
      readonly postgresCount: number;
      readonly redisCount: number | null;
      readonly redisCountInvalid?: true;
      readonly driftRequests: number | null;
      readonly thresholdRequests: number;
    }
  | {
      readonly type: 'failed';
      readonly organizationId: string;
      readonly month: string;
      readonly reconciled: number;
      readonly overQuota: number;
      readonly driftedOrganizations: number;
      readonly driftRequests: number;
      readonly failed: 1;
    }
  | {
      readonly type: 'summary';
      readonly month: string;
      readonly summary: QuotaReconciliationSummary;
    }
  | {
      readonly type: 'preview_summary';
      readonly month: string;
      readonly summary: QuotaReconciliationSummary;
    };

class QuotaReconciliationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = QuotaReconciliationError.name;
  }
}

export class InvalidQuotaReconciliationMonthError extends QuotaReconciliationError {
  constructor() {
    super(
      'INVALID_QUOTA_RECONCILIATION_MONTH',
      'invalid quota reconciliation month',
    );
    this.name = InvalidQuotaReconciliationMonthError.name;
  }
}

export class QuotaReconciliationReadError extends QuotaReconciliationError {
  constructor() {
    super(
      'QUOTA_RECONCILIATION_READ_FAILED',
      'quota reconciliation read failed',
    );
    this.name = QuotaReconciliationReadError.name;
  }
}

export class QuotaReconciliationSnapshotError extends QuotaReconciliationError {
  constructor() {
    super(
      'QUOTA_RECONCILIATION_SNAPSHOT_INVALID',
      'quota reconciliation snapshot is invalid',
    );
    this.name = QuotaReconciliationSnapshotError.name;
  }
}

export class QuotaReconciliationWriteError extends QuotaReconciliationError {
  constructor(readonly organizationId: string) {
    super('QUOTA_RECONCILIATION_WRITE_FAILED', 'quota reconciliation failed');
    this.name = QuotaReconciliationWriteError.name;
  }
}

const QUOTA_HISTORY_MONTHS = 12;

function invalidMonth(): never {
  throw new InvalidQuotaReconciliationMonthError();
}

export function parseTargetMonth(
  raw: string | undefined,
  now: Date = new Date(),
): QuotaReconciliationTarget {
  if (Number.isNaN(now.getTime())) {
    throw new QuotaReconciliationError(
      'QUOTA_RECONCILIATION_CLOCK_INVALID',
      'current time is invalid',
    );
  }

  const current = quotaPeriod(now);
  const value = raw ?? current.key;
  const target = typeof value === 'string' ? parseQuotaMonth(value) : undefined;
  if (target === undefined) {
    return invalidMonth();
  }
  const currentIndex = current.year * 12 + current.monthIndex;
  const targetIndex = target.year * 12 + target.monthIndex;
  if (
    targetIndex > currentIndex ||
    targetIndex < currentIndex - QUOTA_HISTORY_MONTHS
  ) {
    return invalidMonth();
  }

  return {
    month: target.key,
    from: target.start,
    to: target.end,
  };
}

interface OrderedSnapshot {
  readonly organizationId: string;
  readonly billableCount: number;
  readonly quota: number;
  readonly overQuota: boolean;
  readonly excess: number;
}

interface QuotaReconciliationOptions {
  readonly dryRun?: boolean;
  readonly driftThresholdAbs?: number;
  readonly driftThresholdFraction?: number;
  readonly restoreCounter?: QuotaCounterRestorePort;
}

function orderedSnapshots(
  snapshots: readonly QuotaOrganizationSnapshot[],
): readonly OrderedSnapshot[] {
  const candidate: unknown = snapshots;
  if (!Array.isArray(candidate)) {
    throw new QuotaReconciliationSnapshotError();
  }
  return snapshots
    .filter((snapshot) => {
      if (!isRecord(snapshot)) {
        throw new QuotaReconciliationSnapshotError();
      }
      return snapshot.monthlyRequestQuota !== null;
    })
    .map((snapshot) => {
      if (
        typeof snapshot.organizationId !== 'string' ||
        snapshot.organizationId.length === 0 ||
        !isUsableCount(snapshot.monthlyRequestQuota) ||
        !isUsableCount(snapshot.billableRequestCount)
      ) {
        throw new QuotaReconciliationSnapshotError();
      }

      // Graded admission refuses at `count >= quota`, so a count equal to the
      // quota is over the allowance here too (#1747): the report must agree
      // with enforcement at the boundary. A quota of 0 with no usage is an
      // Organization without Production access (ADR-0271), not an overage.
      const overQuota =
        snapshot.billableRequestCount > 0 &&
        snapshot.billableRequestCount >= snapshot.monthlyRequestQuota;
      return {
        organizationId: snapshot.organizationId,
        billableCount: snapshot.billableRequestCount,
        quota: snapshot.monthlyRequestQuota,
        overQuota,
        excess: overQuota
          ? snapshot.billableRequestCount - snapshot.monthlyRequestQuota
          : 0,
      };
    })
    .sort((left, right) => {
      if (left.organizationId < right.organizationId) return -1;
      if (left.organizationId > right.organizationId) return 1;
      return 0;
    });
}

export class QuotaReconciliationService {
  constructor(
    private readonly snapshotPort: QuotaReconciliationSnapshotPort,
    private readonly counterPort: QuotaCounterOverwritePort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async reconcileResilient(
    requestedMonth?: string,
    emit: (event: QuotaReconciliationEvent) => void = () => undefined,
    options: {
      readonly driftThresholdAbs?: number;
      readonly driftThresholdFraction?: number;
    } = {},
  ): Promise<QuotaReconciliationSummary> {
    return this.run(
      requestedMonth,
      emit,
      { driftThresholdAbs: 0, ...options },
      'report',
    );
  }

  async reconcile(
    requestedMonth?: string,
    emit: (event: QuotaReconciliationEvent) => void = () => undefined,
    options: QuotaReconciliationOptions = {},
  ): Promise<QuotaReconciliationSummary> {
    return this.run(requestedMonth, emit, options, 'reject');
  }

  private async restoreOrganization(
    snapshot: OrderedSnapshot,
    month: string,
    restore: QuotaCounterRestorePort,
    dryRun: boolean,
  ): Promise<Extract<QuotaReconciliationEvent, { type: 'never_lower' }>> {
    // After a restore, durable usage may be older than the surviving counter.
    // An invalid surviving value cannot establish a safe lower bound.
    const redisCount = await restore.readNullable({
      organizationId: snapshot.organizationId,
      month,
    });
    let outcome: 'preserved' | 'raised' =
      redisCount !== null && redisCount > snapshot.billableCount
        ? 'preserved'
        : 'raised';
    if (
      outcome === 'raised' &&
      (redisCount === null || redisCount < snapshot.billableCount) &&
      !dryRun
    ) {
      outcome = await restore.raiseOnly({
        organizationId: snapshot.organizationId,
        month,
        count: snapshot.billableCount,
      });
    }
    return {
      type: 'never_lower',
      organizationId: snapshot.organizationId,
      month,
      postgresCount: snapshot.billableCount,
      redisCount,
      outcome,
    };
  }

  private async run(
    requestedMonth: string | undefined,
    emit: (event: QuotaReconciliationEvent) => void,
    options: QuotaReconciliationOptions,
    failurePolicy: 'report' | 'reject',
  ): Promise<QuotaReconciliationSummary> {
    const target = parseTargetMonth(requestedMonth, this.now());
    let sourceSnapshots: readonly QuotaOrganizationSnapshot[];
    try {
      sourceSnapshots = await this.snapshotPort.list(target);
    } catch {
      throw new QuotaReconciliationReadError();
    }
    const snapshots = orderedSnapshots(sourceSnapshots);
    let reconciled = 0;
    let overQuota = 0;
    let driftedCount = 0;
    let driftRequests = 0;
    let failed = 0;
    let firstFailure: string | undefined;
    function failOrganization(organizationId: string, error: unknown): never {
      failed += 1;
      firstFailure ??= organizationId;
      emit({
        type: 'failed',
        organizationId,
        month: target.month,
        reconciled,
        overQuota,
        driftedOrganizations: driftedCount,
        driftRequests,
        failed: 1,
      });
      if (error instanceof QuotaReconciliationCounterUnavailableError) {
        throw error;
      }
      throw new QuotaReconciliationWriteError(organizationId);
    }

    for (const snapshot of snapshots) {
      try {
        if (options.restoreCounter !== undefined) {
          let event: Extract<QuotaReconciliationEvent, { type: 'never_lower' }>;
          try {
            event = await this.restoreOrganization(
              snapshot,
              target.month,
              options.restoreCounter,
              options.dryRun === true,
            );
          } catch (error) {
            failOrganization(snapshot.organizationId, error);
          }
          emit(event);
          if (snapshot.overQuota) {
            overQuota += 1;
          }
          reconciled += 1;
          continue;
        }
        let currentCount: number | null;
        try {
          currentCount = await this.counterPort.read({
            organizationId: snapshot.organizationId,
            month: target.month,
          });
        } catch (error) {
          if (error instanceof InvalidQuotaReconciliationCounterError) {
            currentCount = null;
          } else {
            failOrganization(snapshot.organizationId, error);
          }
        }

        const drift =
          currentCount === null
            ? null
            : Math.abs(currentCount - snapshot.billableCount);
        const threshold = Math.max(
          options.driftThresholdAbs ?? 0,
          (options.driftThresholdFraction ?? 0) * snapshot.billableCount,
        );
        const needsCorrection = drift === null || drift > threshold;
        // Without a threshold the run is the exact operator/nightly overwrite: it
        // rewrites every key, which also materialises zero counters and renews TTL.
        const exactOverwrite =
          options.driftThresholdAbs === undefined &&
          options.driftThresholdFraction === undefined;
        if ((exactOverwrite || needsCorrection) && options.dryRun !== true) {
          try {
            await this.counterPort.overwrite({
              organizationId: snapshot.organizationId,
              month: target.month,
              count: snapshot.billableCount,
            });
          } catch (error) {
            failOrganization(snapshot.organizationId, error);
          }
        }

        if (snapshot.overQuota) {
          overQuota += 1;
        }
        if (needsCorrection) {
          driftedCount += 1;
          driftRequests += drift ?? 0;
        }
        reconciled += 1;
        emit({
          type: options.dryRun === true ? 'preview' : 'reconciled',
          result: { ...snapshot, month: target.month },
        });
        if (needsCorrection) {
          const detail = {
            organizationId: snapshot.organizationId,
            month: target.month,
            postgresCount: snapshot.billableCount,
            redisCount: currentCount,
            ...(currentCount === null
              ? { redisCountInvalid: true as const }
              : {}),
            driftRequests: drift,
            thresholdRequests: threshold,
          };
          if (options.dryRun === true) {
            emit({ type: 'drift_preview', ...detail });
          } else {
            emit({ type: 'drift_corrected', ...detail });
          }
        }
      } catch (error) {
        if (error instanceof QuotaReconciliationCounterUnavailableError) break;
        if (!(error instanceof QuotaReconciliationWriteError)) throw error;
      }
    }

    const summary = {
      reconciled,
      overQuota,
      driftedOrganizations: driftedCount,
      driftRequests,
      failed,
    } as const;
    emit({
      type: options.dryRun === true ? 'preview_summary' : 'summary',
      month: target.month,
      summary,
    });
    if (firstFailure !== undefined && failurePolicy === 'reject') {
      throw new QuotaReconciliationWriteError(firstFailure);
    }
    return summary;
  }
}
