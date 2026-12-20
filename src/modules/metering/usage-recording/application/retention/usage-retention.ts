import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { calculateMonthAnchoredCutoff } from '@/common/time/month-anchored-cutoff';

export const USAGE_PRUNE_BATCH_SIZE = 1000;
const USAGE_RETENTION_MONTHS = 13;

export interface UsageRetentionCursor {
  readonly createdAt: Date;
  readonly requestId: string;
}

export interface UsageRetentionBatchRequest {
  readonly batchSize: number;
  readonly after?: UsageRetentionCursor;
}

export interface UsageRetentionBatch {
  readonly deleted: number;
  readonly nextCursor?: UsageRetentionCursor;
}

export interface UsageRetentionPort {
  pruneBatch(request: UsageRetentionBatchRequest): Promise<UsageRetentionBatch>;
  /**
   * The same cursor-batched prune for Undelivered responses (ADR-0258),
   * which follow `usage_records` retention on the same run.
   */
  pruneUndeliveredBatch(
    request: UsageRetentionBatchRequest,
  ): Promise<UsageRetentionBatch>;
  pruneDispatchAttempts(cutoff: Date, batchSize: number): Promise<number>;
  previewPrune?(cutoff: Date): Promise<{
    readonly usageRecords: number;
    readonly dispatchAttempts: number;
    readonly undeliveredResponses: number;
  }>;
  /**
   * Current closure and adjustment identities, read through this same
   * repository connection, for the restore baseline guard (#2440). Optional
   * like `previewPrune`; the command fails closed when a baseline is supplied
   * and it is absent.
   */
  readBillingIdentities?(): Promise<{
    readonly closures: readonly {
      readonly organizationId: string;
      readonly month: string;
      readonly operation: string;
      readonly totalRequests: number;
    }[];
    readonly adjustments: readonly {
      readonly id: string;
      readonly organizationId: string;
      readonly month: string;
    }[];
  }>;
  close?(): Promise<void>;
}

export type UsagePruneErrorCode =
  | 'CONFIGURATION_MISSING'
  | 'DATABASE_FAILURE'
  | 'CLOCK_INVALID';

export class UsagePruneError extends Error {
  constructor(
    readonly code: UsagePruneErrorCode,
    message: string,
  ) {
    super(message);
    this.name = UsagePruneError.name;
  }
}

export type UsageRetentionEvent =
  | {
      readonly type: 'started';
      readonly startedAt: Date;
      readonly cutoff: Date;
      readonly batchSize: number;
    }
  | {
      readonly type: 'completed';
      readonly startedAt: Date;
      readonly completedAt: Date;
      readonly cutoff: Date;
      readonly batchSize: number;
      readonly batches: number;
      readonly deleted: number;
      readonly dispatchAttemptsDeleted: number;
      readonly undeliveredResponsesDeleted: number;
      readonly status: 'completed';
    }
  | {
      readonly type: 'failed';
      readonly startedAt: Date;
      readonly failedAt: Date;
      readonly cutoff: Date | null;
      readonly batchSize: number;
      readonly batches: number;
      readonly deleted: number;
      readonly dispatchAttemptsDeleted: number;
      readonly undeliveredResponsesDeleted: number;
      readonly status: 'failed';
      readonly errorCode: UsagePruneErrorCode;
    };

export interface UsageRetentionSummary {
  readonly cutoff: Date;
  readonly batches: number;
  readonly deleted: number;
  readonly dispatchAttemptsDeleted: number;
  readonly undeliveredResponsesDeleted: number;
}

interface UsageRetentionProgress {
  batches: number;
  deleted: number;
  dispatchAttemptsDeleted: number;
  undeliveredResponsesDeleted: number;
}

function validDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

export function compareUsageRetentionCursor(
  left: UsageRetentionCursor,
  right: UsageRetentionCursor,
): number {
  const timeDifference = left.createdAt.getTime() - right.createdAt.getTime();
  if (timeDifference !== 0) {
    return timeDifference;
  }
  if (left.requestId < right.requestId) {
    return -1;
  }
  if (left.requestId > right.requestId) {
    return 1;
  }
  return 0;
}

function validCursor(value: unknown): value is UsageRetentionCursor {
  return (
    isRecord(value) &&
    'createdAt' in value &&
    value['createdAt'] instanceof Date &&
    validDate(value['createdAt']) &&
    'requestId' in value &&
    typeof value['requestId'] === 'string' &&
    value['requestId'].length > 0
  );
}

export function calculateUsageRetentionCutoff(now: Date): Date {
  if (!validDate(now)) {
    throw new UsagePruneError(
      'CLOCK_INVALID',
      'usage retention clock is invalid',
    );
  }

  return calculateMonthAnchoredCutoff(now, USAGE_RETENTION_MONTHS);
}

function invalidBatch(): never {
  throw new UsagePruneError(
    'DATABASE_FAILURE',
    'usage retention batch response is invalid',
  );
}

export class UsageRetentionService {
  constructor(
    private readonly port: UsageRetentionPort,
    private readonly now: () => Date = () => new Date(),
    private readonly batchSize = USAGE_PRUNE_BATCH_SIZE,
  ) {
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw internalError('usage retention batch size is invalid');
    }
  }

  private async pruneCursorBatches(
    fetchBatch: (
      request: UsageRetentionBatchRequest,
    ) => Promise<UsageRetentionBatch>,
    onBatch: (deleted: number) => void,
  ): Promise<void> {
    let after: UsageRetentionCursor | undefined;
    for (;;) {
      let batch: UsageRetentionBatch;
      try {
        batch = await fetchBatch({
          batchSize: this.batchSize,
          ...(after === undefined ? {} : { after }),
        });
      } catch {
        throw new UsagePruneError(
          'DATABASE_FAILURE',
          'usage retention database operation failed',
        );
      }

      if (
        !isRecord(batch) ||
        !Number.isSafeInteger(batch.deleted) ||
        batch.deleted < 0 ||
        batch.deleted > this.batchSize
      ) {
        invalidBatch();
      }
      if (batch.deleted === 0) break;
      if (!validCursor(batch.nextCursor)) invalidBatch();
      if (
        after !== undefined &&
        compareUsageRetentionCursor(batch.nextCursor, after) <= 0
      ) {
        invalidBatch();
      }

      onBatch(batch.deleted);
      after = batch.nextCursor;
    }
  }

  private async pruneUsageRecords(
    progress: UsageRetentionProgress,
  ): Promise<void> {
    await this.pruneCursorBatches(
      async (request) => this.port.pruneBatch(request),
      (deleted) => {
        progress.batches += 1;
        progress.deleted += deleted;
      },
    );
  }

  private async pruneUndeliveredResponses(
    progress: UsageRetentionProgress,
  ): Promise<void> {
    await this.pruneCursorBatches(
      async (request) => this.port.pruneUndeliveredBatch(request),
      (deleted) => {
        progress.undeliveredResponsesDeleted += deleted;
      },
    );
  }

  private async pruneDispatchAttempts(
    cutoff: Date,
    progress: UsageRetentionProgress,
  ): Promise<void> {
    for (;;) {
      let deleted: number;
      try {
        deleted = await this.port.pruneDispatchAttempts(cutoff, this.batchSize);
      } catch {
        throw new UsagePruneError(
          'DATABASE_FAILURE',
          'dispatch attempt retention database operation failed',
        );
      }
      if (
        !Number.isSafeInteger(deleted) ||
        deleted < 0 ||
        deleted > this.batchSize
      ) {
        invalidBatch();
      }
      if (deleted === 0) break;
      progress.dispatchAttemptsDeleted += deleted;
    }
  }

  async prune(
    emit: (event: UsageRetentionEvent) => void = () => undefined,
  ): Promise<UsageRetentionSummary> {
    const startedAt = this.now();
    let cutoff: Date | null = null;
    const progress: UsageRetentionProgress = {
      batches: 0,
      deleted: 0,
      dispatchAttemptsDeleted: 0,
      undeliveredResponsesDeleted: 0,
    };

    try {
      cutoff = calculateUsageRetentionCutoff(startedAt);
      emit({
        type: 'started',
        startedAt,
        cutoff,
        batchSize: this.batchSize,
      });

      await this.pruneUsageRecords(progress);
      await this.pruneDispatchAttempts(cutoff, progress);
      await this.pruneUndeliveredResponses(progress);

      const summary = {
        cutoff,
        ...progress,
      } as const;
      emit({
        type: 'completed',
        startedAt,
        completedAt: this.now(),
        cutoff,
        batchSize: this.batchSize,
        ...progress,
        status: 'completed',
      });
      return summary;
    } catch (error) {
      const safeError =
        error instanceof UsagePruneError
          ? error
          : new UsagePruneError('DATABASE_FAILURE', 'usage retention failed');
      emit({
        type: 'failed',
        startedAt,
        failedAt: this.now(),
        cutoff,
        batchSize: this.batchSize,
        ...progress,
        status: 'failed',
        errorCode: safeError.code,
      });
      throw safeError;
    }
  }
}
