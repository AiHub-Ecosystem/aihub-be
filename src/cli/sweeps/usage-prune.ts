import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import {
  compareBillingAgainstBaseline,
  refuseOnMissingBaselineRows,
  restoreGuardRequired,
} from '@/cli/commands/restore/restore-guard';
import { internalError } from '@/common/errors/app-error';
import { PostgresBillingIdentityReader } from '@/modules/metering/billing/infrastructure/postgres-billing-identities';
import {
  UsagePruneError,
  type UsageRetentionPort,
  UsageRetentionService,
  type UsageRetentionSummary,
  calculateUsageRetentionCutoff,
} from '@/modules/metering/public/usage-retention';
import { PostgresUsageRetentionRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-retention.repository';
import {
  WRITING_CHART_REVOCATION_AUDIT_BATCH_SIZE,
  type WritingChartRevocationAuditRepositoryPort,
  WritingChartRevocationAuditRetentionService,
  calculateWritingChartRevocationAuditCutoff,
} from '@/modules/writing/public/chart-uploads';

import {
  type ParsedUsagePruneArguments,
  type UsagePruneCliInput,
  emitFailure,
  formatUsageRetentionEvent,
  parseUsagePruneArguments,
  previewUsageRetentionCounts,
  safePreviewCount,
  shouldPruneWritingChartAudits,
  timestamp,
} from './usage-prune-support';

export {
  formatUsageRetentionEvent,
  parseUsagePruneArguments,
  type ParsedUsagePruneArguments,
  type UsagePruneCliInput,
};

async function createWritingChartAuditRepository(
  input: UsagePruneCliInput,
): Promise<WritingChartRevocationAuditRepositoryPort> {
  try {
    const repository =
      input.writingChartAuditRepository ??
      (
        await import('@/cli/clients/operator/operator-writing-chart-client')
      ).createOperatorWritingChartRevocationAuditClient(input.databaseUrl);
    return await repository;
  } catch {
    throw new UsagePruneError(
      'DATABASE_FAILURE',
      'Writing chart revocation audit preview setup failed',
    );
  }
}

async function previewWritingChartAudits(
  input: UsagePruneCliInput,
  emit: (line: string) => void,
): Promise<void> {
  const auditRepository = await createWritingChartAuditRepository(input);
  const auditCutoff = calculateWritingChartRevocationAuditCutoff(
    input.clock?.() ?? input.now ?? new Date(),
  );
  let auditCount: number | undefined;
  let failed = false;
  try {
    auditCount = await auditRepository.countExpired(auditCutoff);
    if (!safePreviewCount(auditCount)) {
      throw internalError('writing chart audit preview is invalid');
    }
  } catch {
    failed = true;
  }
  try {
    await auditRepository.close?.();
  } catch {
    failed = true;
  }
  if (failed || auditCount === undefined) {
    throw new UsagePruneError(
      'DATABASE_FAILURE',
      'Writing chart revocation audit preview failed',
    );
  }
  emit(
    JSON.stringify({
      event: 'writing_chart_revocation_audit_prune_preview',
      cutoff: timestamp(auditCutoff),
      cutoff_source: input.cutoffSource ?? 'process',
      would_delete: auditCount,
      status: 'preview',
    }),
  );
}

async function previewUsagePrune(
  input: UsagePruneCliInput,
  repository: UsageRetentionPort,
  cutoff: Date,
  emit: (line: string) => void,
): Promise<UsageRetentionSummary> {
  const usageCounts = await previewUsageRetentionCounts(repository, cutoff);

  emit(
    JSON.stringify({
      event: 'usage_prune_preview',
      cutoff: timestamp(cutoff),
      cutoff_source: input.cutoffSource ?? 'process',
      would_delete: {
        usage_records: usageCounts.usageRecords,
        dispatch_attempts: usageCounts.dispatchAttempts,
        undelivered_responses: usageCounts.undeliveredResponses,
      },
      status: 'preview',
    }),
  );

  if (shouldPruneWritingChartAudits(input)) {
    await previewWritingChartAudits(input, emit);
  }

  return {
    cutoff,
    batches: 0,
    deleted: 0,
    dispatchAttemptsDeleted: 0,
    undeliveredResponsesDeleted: 0,
  };
}

async function openUsageRetentionRepository(
  input: UsagePruneCliInput,
  databaseUrl: string,
  clock: () => Date,
  emit: (line: string) => void,
): Promise<UsageRetentionPort> {
  try {
    if (input.repository !== undefined) return input.repository;
    const client = await createOperatorMeteringClient(databaseUrl);
    // Composition root: the billing identity adapter is built here and
    // handed over as the typed port, so retention never imports it.
    return new PostgresUsageRetentionRepository(
      client,
      new PostgresBillingIdentityReader(client),
    );
  } catch {
    const error = new UsagePruneError(
      'DATABASE_FAILURE',
      'usage retention database setup failed',
    );
    emitFailure(emit, clock(), error.code);
    throw error;
  }
}

async function runUsagePrunePreview(
  input: UsagePruneCliInput,
  repository: UsageRetentionPort,
  clock: () => Date,
  emit: (line: string) => void,
): Promise<UsageRetentionSummary> {
  let cutoff: Date;
  try {
    cutoff = calculateUsageRetentionCutoff(clock());
  } catch {
    const error = new UsagePruneError(
      'CLOCK_INVALID',
      'usage retention clock is invalid',
    );
    emitFailure(emit, clock(), error.code);
    await repository.close?.().catch(() => undefined);
    throw error;
  }
  try {
    return await previewUsagePrune(input, repository, cutoff, emit);
  } catch (error) {
    emitFailure(
      emit,
      clock(),
      error instanceof UsagePruneError ? error.code : 'DATABASE_FAILURE',
      {
        cutoff,
      },
    );
    throw error;
  }
}

/**
 * A prune deletes usage and dispatch evidence, which a restore baseline may
 * still need to reconcile a lost window (#2440): with a baseline supplied, it
 * refuses while a closure or adjustment of that baseline is missing.
 */
async function requireBaselineRows(
  input: UsagePruneCliInput,
  repository: UsageRetentionPort,
  emit: (line: string) => void,
): Promise<void> {
  if (input.baseline === undefined) {
    // Under a held fence a prune without a baseline could delete the only
    // evidence of the restore's lost window, so it is refused. Outside a
    // restore the scheduled prune keeps running unguarded.
    if (restoreGuardRequired()) {
      throw new UsagePruneError(
        'DATABASE_FAILURE',
        'a restore fence holds; pass --baseline before pruning usage evidence',
      );
    }
    return;
  }
  if (repository.readBillingIdentities === undefined) {
    throw new UsagePruneError(
      'DATABASE_FAILURE',
      'usage retention cannot read billing identities for the restore guard',
    );
  }
  refuseOnMissingBaselineRows(
    'usage:prune',
    compareBillingAgainstBaseline(
      input.baseline,
      await repository.readBillingIdentities(),
    ),
    emit,
  );
}

async function runUsageRetention(
  input: UsagePruneCliInput,
  repository: UsageRetentionPort,
  clock: () => Date,
  emit: (line: string) => void,
): Promise<UsageRetentionSummary> {
  const service = new UsageRetentionService(repository, clock);
  let summary: UsageRetentionSummary | undefined;
  let completionLine: string | undefined;
  let operationError: unknown;
  let operationFailed = false;
  try {
    summary = await service.prune((event) => {
      if (event.type === 'completed') {
        completionLine = formatUsageRetentionEvent(event, input.cutoffSource);
        return;
      }
      emit(formatUsageRetentionEvent(event, input.cutoffSource));
    });
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }

  try {
    await repository.close?.();
  } catch {
    if (!operationFailed) {
      const error = new UsagePruneError(
        'DATABASE_FAILURE',
        'usage retention database shutdown failed',
      );
      emitFailure(emit, clock(), error.code, {
        cutoff: summary?.cutoff ?? null,
        batches: summary?.batches ?? 0,
        deleted: summary?.deleted ?? 0,
        dispatchAttemptsDeleted: summary?.dispatchAttemptsDeleted ?? 0,
        undeliveredResponsesDeleted: summary?.undeliveredResponsesDeleted ?? 0,
      });
      operationFailed = true;
      operationError = error;
    }
  }

  if (operationFailed) {
    throw operationError;
  }
  if (summary === undefined || completionLine === undefined) {
    const error = new UsagePruneError(
      'DATABASE_FAILURE',
      'usage retention did not complete',
    );
    emitFailure(emit, clock(), error.code, {
      cutoff: summary?.cutoff ?? null,
    });
    throw error;
  }
  // Emitted here, not after the audit prune: these deletes are already
  // committed, and an audit failure must not hide them (#892).
  emit(completionLine);
  return summary;
}

async function pruneWritingChartAudits(
  input: UsagePruneCliInput,
  databaseUrl: string,
  clock: () => Date,
  emit: (line: string) => void,
): Promise<void> {
  const startedAt = clock();
  let auditRepository = input.writingChartAuditRepository;
  let auditSummary:
    | Awaited<ReturnType<WritingChartRevocationAuditRetentionService['prune']>>
    | undefined;
  let failed = false;
  try {
    auditRepository ??= await (
      await import('@/cli/clients/operator/operator-writing-chart-client')
    ).createOperatorWritingChartRevocationAuditClient(databaseUrl);
    auditSummary = await new WritingChartRevocationAuditRetentionService(
      auditRepository,
      clock,
    ).prune();
  } catch {
    failed = true;
  } finally {
    try {
      await auditRepository?.close?.();
    } catch {
      failed = true;
    }
  }

  if (failed || auditSummary === undefined) {
    emit(
      JSON.stringify({
        event: 'writing_chart_revocation_audit_prune_failed',
        failed_at: timestamp(clock()),
        status: 'failed',
        error_code: 'DATABASE_FAILURE',
      }),
    );
    throw new UsagePruneError(
      'DATABASE_FAILURE',
      'Writing chart revocation audit retention failed',
    );
  }
  emit(
    JSON.stringify({
      event: 'writing_chart_revocation_audit_prune_completed',
      started_at: timestamp(startedAt),
      completed_at: timestamp(clock()),
      cutoff: timestamp(auditSummary.cutoff),
      cutoff_source: input.cutoffSource ?? 'process',
      batch_size: WRITING_CHART_REVOCATION_AUDIT_BATCH_SIZE,
      batches: auditSummary.batches,
      deleted: auditSummary.deleted,
      status: 'completed',
    }),
  );
}

export async function runUsagePruneCommand(
  input: UsagePruneCliInput,
): Promise<UsageRetentionSummary> {
  const emit = input.emit ?? console.log;
  const clock = input.clock ?? (() => input.now ?? new Date());
  let args: ParsedUsagePruneArguments;
  try {
    args = parseUsagePruneArguments(input);
  } catch (error) {
    if (error instanceof UsagePruneError) {
      emitFailure(emit, clock(), error.code);
    }
    throw error;
  }
  const { databaseUrl, dryRun } = args;
  const repository = await openUsageRetentionRepository(
    input,
    databaseUrl,
    clock,
    emit,
  );
  await requireBaselineRows(input, repository, emit);

  if (dryRun) {
    return runUsagePrunePreview(input, repository, clock, emit);
  }

  const summary = await runUsageRetention(input, repository, clock, emit);
  if (shouldPruneWritingChartAudits(input)) {
    await pruneWritingChartAudits(input, databaseUrl, clock, emit);
  }
  return summary;
}
