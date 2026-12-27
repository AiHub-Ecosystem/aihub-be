import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import {
  type RestoreBaseline,
  compareBillingAgainstBaseline,
  refuseOnMissingBaselineRows,
  restoreGuardRequired,
} from '@/cli/commands/restore/restore-guard';
import { listInternalApiKeyIds } from '@/modules/identity/api-keys/infrastructure/postgres-internal-api-keys';
import { PostgresBillingStatementRepository } from '@/modules/metering/billing/infrastructure/postgres-billing-statement.repository';
import {
  type BillingAdjustmentTarget,
  type BillingStatement,
  BillingStatementError,
  type BillingStatementRepositoryPort,
  BillingStatementService,
  type ScopedBillingIdentities,
  parseBillingMonth,
} from '@/modules/metering/public/billing-statement';

export interface BillingStatementCliInput {
  readonly databaseUrl: string;
  readonly month: string;
  /** A restore baseline: refuse a write while one of its rows is missing. */
  readonly baseline?: RestoreBaseline;
  /** Omitted for every Organization. */
  readonly organizationId?: string;
  /** Present to close the month as this actor. */
  readonly closeAs?: string;
  readonly repository?: BillingStatementRepositoryPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export interface BillingAdjustCliInput {
  readonly id: string;
  readonly databaseUrl: string;
  readonly organizationId: string;
  readonly month: string;
  readonly operation: string;
  readonly requests: number;
  readonly reason: string;
  readonly corrects: BillingAdjustmentTarget;
  readonly actor: string;
  /** A restore baseline: refuse a write while one of its rows is missing. */
  readonly baseline?: RestoreBaseline;
  readonly repository?: BillingStatementRepositoryPort;
  readonly emit?: (line: string) => void;
}

async function openRepository(
  databaseUrl: string,
  repository: BillingStatementRepositoryPort | undefined,
): Promise<BillingStatementRepositoryPort> {
  if (repository !== undefined) {
    return repository;
  }
  if (databaseUrl.trim().length === 0) {
    throw new BillingStatementError(
      'BILLING_DATABASE_FAILURE',
      'DATABASE_URL is required',
    );
  }
  return new PostgresBillingStatementRepository(
    await createOperatorMeteringClient(databaseUrl),
    listInternalApiKeyIds,
  );
}

export function formatBillingStatement(
  statement: BillingStatement,
): readonly string[] {
  const month = statement.month.label;
  const out: string[] = [];
  for (const line of statement.lines) {
    out.push(
      JSON.stringify({
        event: 'billing_statement_line',
        month,
        organization_id: line.organizationId,
        operation: line.operation,
        billable_requests: line.billableRequests,
        background_completion_requests: line.backgroundCompletionRequests,
        adjustment_requests: line.adjustmentRequests,
        total_requests: line.totalRequests,
        billed_undelivered_requests: line.billedUndeliveredRequests,
        quota_unverified: line.quotaUnverified,
        excluded: {
          replay: line.excludedReplays,
          failure: line.excludedFailures,
          internal: line.excludedInternal,
          non_production: line.excludedNonProduction,
        },
      }),
    );
    if (line.excludedInternal > 0) {
      out.push(
        JSON.stringify({
          event: 'billing_statement_internal',
          month,
          organization_id: line.organizationId,
          operation: line.operation,
          requests: line.excludedInternal,
        }),
      );
    }
  }
  // Served past a Hard stop quota, not billed (ADR-0260): shown for audit.
  for (const over of statement.overQuota) {
    out.push(
      JSON.stringify({
        event: 'billing_statement_over_quota',
        month,
        organization_id: over.organizationId,
        quota: over.quota,
        served_requests: over.servedRequests,
        not_billed_requests: over.notBilledRequests,
      }),
    );
  }
  for (const adjustment of statement.adjustments) {
    out.push(
      JSON.stringify({
        event: 'billing_statement_adjustment',
        month,
        id: adjustment.id,
        organization_id: adjustment.organizationId,
        operation: adjustment.operation,
        requests: adjustment.requests,
        reason: adjustment.reason,
        corrects:
          'requestIds' in adjustment.corrects
            ? { request_ids: adjustment.corrects.requestIds }
            : { period: adjustment.corrects.period },
        actor: adjustment.actor,
        actor_source: adjustment.actorSource,
        created_at: adjustment.createdAt.toISOString(),
      }),
    );
  }
  for (const closed of statement.closed) {
    out.push(
      JSON.stringify({
        event: 'billing_statement_closed',
        month,
        organization_id: closed.organizationId,
        closed_by: closed.closedBy,
        actor_source: closed.actorSource,
        closed_at: closed.closedAt.toISOString(),
      }),
    );
  }
  for (const difference of statement.differences) {
    out.push(
      JSON.stringify({
        event: 'billing_statement_difference',
        month,
        organization_id: difference.organizationId,
        operation: difference.operation,
        closed_total: difference.closedTotal,
        current_total: difference.currentTotal,
      }),
    );
  }
  out.push(
    JSON.stringify({
      event: 'billing_statement_summary',
      month,
      window_from: statement.month.from.toISOString(),
      window_to: statement.month.to.toISOString(),
      organizations: new Set(statement.lines.map((l) => l.organizationId)).size,
      total_requests: statement.lines.reduce((s, l) => s + l.totalRequests, 0),
      not_billed_requests: statement.overQuota.reduce(
        (s, o) => s + o.notBilledRequests,
        0,
      ),
      differences: statement.differences.length,
    }),
  );
  return out;
}

function failure(error: unknown): BillingStatementError {
  return error instanceof BillingStatementError
    ? error
    : new BillingStatementError(
        'BILLING_DATABASE_FAILURE',
        'billing database operation failed',
      );
}

async function closed<T>(
  repository: BillingStatementRepositoryPort,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } finally {
    await repository.close?.().catch(() => undefined);
  }
}

/**
 * The restore guard (#2440, ADR-0275) runs before any billing write: while a
 * supplied baseline has a closure or adjustment this database lost, a close
 * or adjustment could reopen a closed month or drop a credit. A close is
 * checked per Organization under the billing lock's transaction, so RLS and a
 * concurrent close are both seen; a read-only statement is never guarded.
 */
async function requireBaselineRows(
  baseline: RestoreBaseline | undefined,
  emit: (line: string) => void,
): Promise<
  ((identities: ScopedBillingIdentities) => Promise<void>) | undefined
> {
  if (baseline === undefined) {
    // While a fence holds, a billing write without a baseline is refused: the
    // baseline is the only account of the restore's lost window.
    if (restoreGuardRequired()) {
      throw new BillingStatementError(
        'BILLING_DATABASE_FAILURE',
        'a restore fence holds; pass --baseline so billing writes cannot hide lost rows',
      );
    }
    return undefined;
  }
  // The guard runs under the close's own month lock and transaction, so a
  // concurrent close or adjustment cannot slip between the check and the
  // write. It compares only the baseline rows of the locked Organization and
  // month, never every row of the whole baseline (ADR-0275).
  return async (identities) => {
    refuseOnMissingBaselineRows(
      'billing:statement',
      compareBillingAgainstBaseline(baseline, identities, identities.scope),
      emit,
    );
  };
}

/** `billing:statement` (ADR-0097). A closed month is compared, never rewritten. */
export async function runBillingStatementCommand(
  input: BillingStatementCliInput,
): Promise<BillingStatement> {
  const emit = input.emit ?? console.log;
  try {
    const month = parseBillingMonth(input.month);
    const repository = await openRepository(
      input.databaseUrl,
      input.repository,
    );
    // A close, all-Organization or scoped, resolves its affected set inside the
    // service and guards each one under its own month lock.
    const guard =
      input.closeAs === undefined
        ? undefined
        : await requireBaselineRows(input.baseline, emit);
    const statement = await closed(repository, async () =>
      new BillingStatementService(repository).statement({
        month,
        ...(input.organizationId === undefined
          ? {}
          : { organizationId: input.organizationId }),
        ...(input.closeAs === undefined ? {} : { closeAs: input.closeAs }),
        ...(input.closeAs === undefined || input.baseline === undefined
          ? {}
          : {
              // An Organization the baseline covers is closed and guarded
              // even when the restore left it no usage line (#2440).
              guardOrganizations: [
                ...new Set(
                  [
                    ...input.baseline.billing.closures,
                    ...input.baseline.billing.adjustments,
                  ]
                    // Only this statement's month: a historical baseline row
                    // must not pull an unrelated Organization into the close
                    // set and create an empty closure for it.
                    .filter((row) => row.month === month.label)
                    .map((row) => row.organizationId)
                    .filter(
                      (id) =>
                        input.organizationId === undefined ||
                        id === input.organizationId,
                    ),
                ),
              ],
            }),
        ...(guard === undefined ? {} : { guard }),
        now: input.now?.() ?? new Date(),
      }),
    );
    for (const line of formatBillingStatement(statement)) {
      emit(line);
    }
    return statement;
  } catch (error) {
    const safe = failure(error);
    emit(
      JSON.stringify({
        event: 'billing_statement_failed',
        month: input.month,
        error_code: safe.code,
        // A close that stopped partway: closed Organizations stay closed and
        // re-running the command closes the rest (#1618, ADR-0151).
        ...(safe.progress === undefined
          ? {}
          : {
              closed_organizations: safe.progress.closed,
              ...(safe.progress.failed === undefined
                ? {}
                : { failed_organization: safe.progress.failed }),
            }),
      }),
    );
    throw safe;
  }
}

/** `billing:adjust` (ADR-0097). Never edits a usage record. */
export async function runBillingAdjustCommand(
  input: BillingAdjustCliInput,
): Promise<string> {
  const emit = input.emit ?? console.log;
  const id = input.id;
  try {
    if (!Object.hasOwn(OPERATION_CATALOG, input.operation)) {
      throw new BillingStatementError(
        'BILLING_INVALID_ADJUSTMENT',
        'unknown operation',
      );
    }
    const month = parseBillingMonth(input.month);
    const repository = await openRepository(
      input.databaseUrl,
      input.repository,
    );
    // The guard compares the affected Organization and month under the
    // adjustment's own month lock, before the write.
    const guard = await requireBaselineRows(input.baseline, emit);
    const result = await closed(repository, async () =>
      new BillingStatementService(repository).adjust(
        {
          id,
          organizationId: input.organizationId,
          month,
          operation: input.operation,
          requests: input.requests,
          reason: input.reason,
          corrects: input.corrects,
          actor: input.actor,
        },
        guard,
      ),
    );
    emit(
      JSON.stringify({
        event:
          result === 'created'
            ? 'billing_adjustment_recorded'
            : 'billing_adjustment_reused',
        id,
        month: month.label,
        organization_id: input.organizationId,
        operation: input.operation,
        requests: input.requests,
      }),
    );
    return id;
  } catch (error) {
    const safe = failure(error);
    emit(
      JSON.stringify({
        event: 'billing_adjustment_failed',
        month: input.month,
        organization_id: input.organizationId,
        error_code: safe.code,
      }),
    );
    throw safe;
  }
}
