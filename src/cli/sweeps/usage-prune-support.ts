import type { RestoreBaseline } from '@/cli/commands/restore/restore-guard';
import { internalError } from '@/common/errors/app-error';
import {
  USAGE_PRUNE_BATCH_SIZE,
  UsagePruneError,
  type UsagePruneErrorCode,
  type UsageRetentionEvent,
  type UsageRetentionPort,
} from '@/modules/metering/public/usage-retention';
import type { WritingChartRevocationAuditRepositoryPort } from '@/modules/writing/public/chart-uploads';

export interface UsagePruneCliInput {
  readonly databaseUrl: string;
  /** A restore baseline: refuse to prune while one of its rows is missing. */
  readonly baseline?: RestoreBaseline;
  readonly dryRun?: boolean;
  readonly cutoffSource?: 'process' | 'database';
  readonly now?: Date;
  readonly clock?: () => Date;
  readonly repository?: UsageRetentionPort;
  readonly writingChartAuditRepository?: WritingChartRevocationAuditRepositoryPort;
  readonly emit?: (line: string) => void;
}

export interface ParsedUsagePruneArguments {
  readonly databaseUrl: string;
  readonly dryRun: boolean;
  readonly cutoffSource?: 'process' | 'database';
}

export function parseUsagePruneArguments(
  input: Pick<UsagePruneCliInput, 'databaseUrl' | 'dryRun' | 'cutoffSource'>,
): ParsedUsagePruneArguments {
  if (input.databaseUrl.trim().length === 0) {
    throw new UsagePruneError(
      'CONFIGURATION_MISSING',
      'DATABASE_URL is required',
    );
  }
  return {
    databaseUrl: input.databaseUrl,
    dryRun: input.dryRun === true,
    ...(input.cutoffSource === undefined
      ? {}
      : { cutoffSource: input.cutoffSource }),
  };
}

export function timestamp(value: Date): string {
  return value.toISOString();
}

export interface UsagePruneFailureProgress {
  readonly cutoff?: Date | null;
  readonly batches?: number;
  readonly deleted?: number;
  readonly dispatchAttemptsDeleted?: number;
  readonly undeliveredResponsesDeleted?: number;
}

export function emitFailure(
  emit: (line: string) => void,
  at: Date,
  errorCode: UsagePruneErrorCode,
  progress: UsagePruneFailureProgress = {},
): void {
  emit(
    formatUsageRetentionEvent({
      type: 'failed',
      startedAt: at,
      failedAt: at,
      cutoff: progress.cutoff ?? null,
      batchSize: USAGE_PRUNE_BATCH_SIZE,
      batches: progress.batches ?? 0,
      deleted: progress.deleted ?? 0,
      dispatchAttemptsDeleted: progress.dispatchAttemptsDeleted ?? 0,
      undeliveredResponsesDeleted: progress.undeliveredResponsesDeleted ?? 0,
      status: 'failed',
      errorCode,
    }),
  );
}

export function formatUsageRetentionEvent(
  event: UsageRetentionEvent,
  cutoffSource?: 'process' | 'database',
): string {
  if (event.type === 'started') {
    return JSON.stringify({
      event: 'usage_prune_started',
      started_at: timestamp(event.startedAt),
      cutoff: timestamp(event.cutoff),
      ...(cutoffSource === undefined ? {} : { cutoff_source: cutoffSource }),
      batch_size: event.batchSize,
    });
  }

  if (event.type === 'completed') {
    return JSON.stringify({
      event: 'usage_prune_completed',
      completed_at: timestamp(event.completedAt),
      cutoff: timestamp(event.cutoff),
      ...(cutoffSource === undefined ? {} : { cutoff_source: cutoffSource }),
      batch_size: event.batchSize,
      batches: event.batches,
      deleted: event.deleted,
      dispatch_attempts_deleted: event.dispatchAttemptsDeleted,
      undelivered_responses_deleted: event.undeliveredResponsesDeleted,
      status: event.status,
    });
  }

  return JSON.stringify({
    event: 'usage_prune_failed',
    failed_at: timestamp(event.failedAt),
    cutoff: event.cutoff === null ? null : timestamp(event.cutoff),
    ...(cutoffSource === undefined ? {} : { cutoff_source: cutoffSource }),
    batch_size: event.batchSize,
    batches: event.batches,
    deleted: event.deleted,
    dispatch_attempts_deleted: event.dispatchAttemptsDeleted,
    undelivered_responses_deleted: event.undeliveredResponsesDeleted,
    status: event.status,
    error_code: event.errorCode,
  });
}

export function safePreviewCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function shouldPruneWritingChartAudits(
  input: UsagePruneCliInput,
): boolean {
  return (
    input.writingChartAuditRepository !== undefined ||
    input.repository === undefined
  );
}

export async function previewUsageRetentionCounts(
  repository: UsageRetentionPort,
  cutoff: Date,
): Promise<{
  readonly usageRecords: number;
  readonly dispatchAttempts: number;
  readonly undeliveredResponses: number;
}> {
  let counts:
    | {
        readonly usageRecords: number;
        readonly dispatchAttempts: number;
        readonly undeliveredResponses: number;
      }
    | undefined;
  let failed = false;
  try {
    if (repository.previewPrune === undefined) {
      throw internalError('usage retention preview is unavailable');
    }
    counts = await repository.previewPrune(cutoff);
    if (
      !safePreviewCount(counts.usageRecords) ||
      !safePreviewCount(counts.dispatchAttempts) ||
      !safePreviewCount(counts.undeliveredResponses)
    ) {
      throw internalError('usage retention preview is invalid');
    }
  } catch {
    failed = true;
  }
  try {
    await repository.close?.();
  } catch {
    failed = true;
  }
  if (failed || counts === undefined) {
    throw new UsagePruneError(
      'DATABASE_FAILURE',
      'usage retention preview failed',
    );
  }
  return counts;
}
