import { type RestoreBaseline } from './restore-baseline';
import { parseRestoreBaselineText } from './restore-baseline-parser';
import { readRestoreFence, readSafeBaselineFile } from './restore-fence';

export type { RestoreBaseline } from './restore-baseline';
/**
 * Billing and usage pruning refuse to run while the closure/adjustment set
 * differs from a supplied baseline by missing rows (ADR-0275): a closed month
 * must not silently reopen and a lost credit must neither disappear nor apply
 * twice. Extra rows are allowed: a later adjustment or closure is a normal
 * append, while a missing one is the loss the baseline proves.
 */
export const RESTORE_BASELINE_GUARDED_COMMANDS = [
  'billing:statement',
  'billing:adjust',
  'usage:prune',
] as const;

/**
 * A write is guarded whenever a restore fence holds: the baseline is the only
 * record of what the restore lost, and none can be captured outside a fence.
 * Outside a restore the guard stays opt-in (`--baseline`), so the routine
 * billing close and the daily scheduled prune keep running.
 */
export function restoreGuardRequired(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readRestoreFence(env) !== undefined;
}

export type RestoreBaselineGuardedCommand =
  (typeof RESTORE_BASELINE_GUARDED_COMMANDS)[number];

export interface RestoreBaselineGuardCurrent {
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
}

export interface RestoreBaselineGuardDifference {
  readonly kind: 'closure' | 'adjustment';
  readonly organizationId: string;
  readonly month: string;
  /** `missing` is a lost row; `conflict` is a row that exists with another total. */
  readonly reason?: 'missing' | 'conflict';
  readonly operation?: string;
  readonly id?: string;
  readonly baselineTotal?: number;
  readonly currentTotal?: number;
}

export interface RestoreBaselineGuardResult {
  readonly blocked: boolean;
  readonly missing: readonly RestoreBaselineGuardDifference[];
}

export function closureKey(row: {
  readonly organizationId: string;
  readonly month: string;
  readonly operation: string;
}): string {
  return `${row.organizationId}\u0000${row.month}\u0000${row.operation}`;
}

export function adjustmentKey(row: {
  readonly id: string;
  readonly organizationId: string;
  readonly month: string;
}): string {
  return `${row.id}\u0000${row.organizationId}\u0000${row.month}`;
}

/** Baseline rows missing from the current set, never the reverse. */
export function compareBillingAgainstBaseline(
  baseline: Pick<RestoreBaseline, 'billing'>,
  current: RestoreBaselineGuardCurrent,
): RestoreBaselineGuardResult {
  const closures = new Map(
    current.closures.map(
      (row) => [closureKey(row), row.totalRequests] as const,
    ),
  );
  const adjustments = new Set(current.adjustments.map(adjustmentKey));
  const missing: RestoreBaselineGuardDifference[] = [];
  for (const row of baseline.billing.closures) {
    const stored = closures.get(closureKey(row));
    if (stored === undefined) {
      missing.push({
        kind: 'closure',
        organizationId: row.organizationId,
        month: row.month,
        operation: row.operation,
        reason: 'missing',
      });
    } else if (stored !== row.totalRequests) {
      // A closed month whose totals changed is a conflict: reinserting the
      // baseline row would hide it, so recovery stops and an operator decides.
      missing.push({
        kind: 'closure',
        organizationId: row.organizationId,
        month: row.month,
        operation: row.operation,
        reason: 'conflict',
        baselineTotal: row.totalRequests,
        currentTotal: stored,
      });
    }
  }
  for (const row of baseline.billing.adjustments) {
    if (!adjustments.has(adjustmentKey(row))) {
      missing.push({
        kind: 'adjustment',
        organizationId: row.organizationId,
        month: row.month,
        id: row.id,
        reason: 'missing',
      });
    }
  }
  return { blocked: missing.length > 0, missing };
}

/** Reads `--baseline` when the command was given one; otherwise there is no guard. */
export function readSuppliedBaseline(
  path: string | undefined,
): RestoreBaseline | undefined {
  if (path === undefined) return undefined;
  return parseRestoreBaselineText(readSafeBaselineFile(path));
}

export function refuseOnMissingBaselineRows(
  command: RestoreBaselineGuardedCommand,
  result: RestoreBaselineGuardResult,
  emit: (line: string) => void,
): void {
  if (!result.blocked) {
    emit(
      JSON.stringify({
        event: 'restore_billing_guard',
        command,
        status: 'clear',
      }),
    );
    return;
  }
  for (const difference of result.missing) {
    emit(
      JSON.stringify({
        event: 'restore_billing_guard_missing',
        command,
        kind: difference.kind,
        organization_id: difference.organizationId,
        month: difference.month,
        ...(difference.reason === undefined
          ? {}
          : { reason: difference.reason }),
        ...(difference.baselineTotal === undefined
          ? {}
          : {
              baseline_total: difference.baselineTotal,
              current_total: difference.currentTotal,
            }),
        ...(difference.operation === undefined
          ? {}
          : { operation: difference.operation }),
        ...(difference.id === undefined ? {} : { id: difference.id }),
      }),
    );
  }
  throw new RestoreBaselineGuardError(result.missing.length);
}

export class RestoreBaselineGuardError extends Error {
  constructor(readonly missingRows: number) {
    super(
      'the billing evidence differs from the restore baseline by missing rows; reconcile and re-insert them first',
    );
    this.name = 'RestoreBaselineGuardError';
  }
}
