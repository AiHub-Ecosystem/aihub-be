import { isUsableCount } from '@/common/counts/is-usable-count';
import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { calculateMonthAnchoredCutoff } from '@/common/time/month-anchored-cutoff';
import type { BillingIdentities } from '@/modules/metering/public/billing-statement';

export const USAGE_PRUNE_BATCH_SIZE = 1000;
const USAGE_RETENTION_MONTHS = 13;

/**
 * The last row a batch deleted. `createdAt` is a string because the column
 * holds microseconds and `Date` holds milliseconds: a rounded cursor makes a
 * later row in the same millisecond look like a step backwards (#1253).
 */
export interface UsageRetentionCursor {
  /** UTC with six fraction digits, so string order is time order. */
  readonly createdAt: string;
  readonly requestId: string;
}

export interface UsageRetentionBatchRequest {
  readonly batchSize: number;
  readonly after?: UsageRetentionCursor;
}

export interface UsageRetentionBatch {
  readonly deleted: number;
  /** Attempts that left with their usage row; see `pruneBatch`. */
  readonly dispatchAttemptsDeleted?: number;
  readonly nextCursor?: UsageRetentionCursor;
}

export interface UsageRetentionPort {
  /**
   * Deletes one batch after `request.after` in the database's
   * `(created_at, request_id)` order. It rejects, and deletes nothing, when
   * the batch would not move the cursor forward in that order.
   *
   * An attempt whose only final evidence is a deleted usage row is deleted
   * with it, even when the attempt itself is not yet past the cutoff (#891).
   * The two rows are stamped at different moments, so the cutoff can fall
   * between them.
   */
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
   * and it is absent. The shape is billing's own typed identity, so the guard
   * compares exact values instead of a narrow copy.
   */
  readBillingIdentities?(): Promise<BillingIdentities>;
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

/**
 * Whether the cursor moved on. The order of request IDs at one instant follows
 * the database collation, so the port checks that order before it commits; here
 * an equal instant only has to name another row.
 */
function cursorAdvanced(
  next: UsageRetentionCursor,
  after: UsageRetentionCursor,
): boolean {
  return next.createdAt === after.createdAt
    ? next.requestId !== after.requestId
    : next.createdAt > after.createdAt;
}

const CURSOR_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function validCursor(value: unknown): value is UsageRetentionCursor {
  return (
    isRecord(value) &&
    'createdAt' in value &&
    typeof value['createdAt'] === 'string' &&
    CURSOR_INSTANT.test(value['createdAt']) &&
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
    onBatch: (batch: UsageRetentionBatch) => void,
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
        batch.deleted > this.batchSize ||
        !isUsableCount(batch.dispatchAttemptsDeleted ?? 0)
      ) {
        invalidBatch();
      }
      if (batch.deleted === 0) break;
      // The batch has committed: count it before a check that may stop the run,
      // so the failed event still reports every delete (#1253).
      onBatch(batch);
      if (!validCursor(batch.nextCursor)) invalidBatch();
      if (after !== undefined && !cursorAdvanced(batch.nextCursor, after)) {
        invalidBatch();
      }
      after = batch.nextCursor;
    }
  }

  private async pruneUsageRecords(
    progress: UsageRetentionProgress,
  ): Promise<void> {
    await this.pruneCursorBatches(
      async (request) => this.port.pruneBatch(request),
      (batch) => {
        progress.batches += 1;
        progress.deleted += batch.deleted;
        progress.dispatchAttemptsDeleted += batch.dispatchAttemptsDeleted ?? 0;
      },
    );
  }

  private async pruneUndeliveredResponses(
    progress: UsageRetentionProgress,
  ): Promise<void> {
    await this.pruneCursorBatches(
      async (request) => this.port.pruneUndeliveredBatch(request),
      (batch) => {
        progress.undeliveredResponsesDeleted += batch.deleted;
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

      // Attempts go first: a usage row is what keeps its attempt out of the
      // unresolved gauge, so the usage must not leave before it (#891).
      await this.pruneDispatchAttempts(cutoff, progress);
      await this.pruneUsageRecords(progress);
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
