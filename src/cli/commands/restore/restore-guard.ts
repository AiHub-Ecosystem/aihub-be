import { canonicalJson } from '@/common/serialization/canonical-json';
import type { BillingIdentities } from '@/modules/metering/public/billing-statement';
import {
  type RestoreBaseline,
  RestoreBaselineError,
  type RestoreSourceIdentity,
  restoreDatabaseEndpointHost,
  sameRestoreSourceIdentity,
} from './restore-baseline';
import { parseRestoreBaselineText } from './restore-baseline-parser';
import {
  readRestoreFence,
  readSafeBaselineFile,
  requireHeldFence,
} from './restore-fence';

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

/** The billing feature's typed identity, so the guard compares exact rows. */
export type RestoreBaselineGuardCurrent = BillingIdentities;

export interface RestoreBaselineGuardDifference {
  readonly kind: 'closure' | 'adjustment';
  readonly organizationId: string;
  readonly month: string;
  /** `missing` is a lost row; `conflict` is a row that exists with other values. */
  readonly reason?: 'missing' | 'conflict';
  readonly operation?: string;
  readonly id?: string;
  /** The identity field that differs for a conflict, when it is not the total. */
  readonly field?: string;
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

/**
 * The fields that make one closure row exactly itself. Any difference is a
 * month closed differently, never a row to reinsert over (ADR-0273).
 */
function closureDifference(
  baseline: RestoreBaseline['billing']['closures'][number],
  current: RestoreBaselineGuardCurrent['closures'][number],
): string | undefined {
  if (baseline.billableRequests !== current.billableRequests) {
    return 'billable_requests';
  }
  if (baseline.adjustmentRequests !== current.adjustmentRequests) {
    return 'adjustment_requests';
  }
  if (baseline.totalRequests !== current.totalRequests) return 'total_requests';
  if (baseline.closedBy !== current.closedBy) return 'closed_by';
  if (baseline.actorSource !== current.actorSource) return 'actor_source';
  if (Date.parse(baseline.closedAt) !== Date.parse(current.closedAt)) {
    return 'closed_at';
  }
  return undefined;
}

/** The fields that make one adjustment row exactly itself. */
function adjustmentDifference(
  baseline: RestoreBaseline['billing']['adjustments'][number],
  current: RestoreBaselineGuardCurrent['adjustments'][number],
): string | undefined {
  if (baseline.operation !== current.operation) return 'operation';
  if (baseline.requests !== current.requests) return 'requests';
  if (baseline.reason !== current.reason) return 'reason';
  if (canonicalJson(baseline.corrects) !== canonicalJson(current.corrects)) {
    return 'corrects';
  }
  if (baseline.actor !== current.actor) return 'actor';
  if (baseline.actorSource !== current.actorSource) return 'actor_source';
  if (Date.parse(baseline.createdAt) !== Date.parse(current.createdAt)) {
    return 'created_at';
  }
  return undefined;
}

/** Baseline rows missing from the current set, never the reverse. */
export function compareBillingAgainstBaseline(
  baseline: Pick<RestoreBaseline, 'billing'>,
  current: RestoreBaselineGuardCurrent,
  /** The Organization and month the locked read covers; omit for all rows. */
  scope?: { readonly organizationId: string; readonly month: string },
): RestoreBaselineGuardResult {
  const inScope = (row: {
    readonly organizationId: string;
    readonly month: string;
  }): boolean =>
    scope === undefined ||
    (row.organizationId === scope.organizationId && row.month === scope.month);
  const closures = new Map(
    current.closures.map((row) => [closureKey(row), row] as const),
  );
  const adjustments = new Map(
    current.adjustments.map((row) => [adjustmentKey(row), row] as const),
  );
  const missing: RestoreBaselineGuardDifference[] = [];
  for (const row of baseline.billing.closures.filter(inScope)) {
    const stored = closures.get(closureKey(row));
    if (stored === undefined) {
      missing.push({
        kind: 'closure',
        organizationId: row.organizationId,
        month: row.month,
        operation: row.operation,
        reason: 'missing',
      });
    } else {
      const field = closureDifference(row, stored);
      if (field === undefined) continue;
      // A closed month whose values changed is a conflict: reinserting the
      // baseline row would hide it, so recovery stops and an operator decides.
      missing.push({
        kind: 'closure',
        organizationId: row.organizationId,
        month: row.month,
        operation: row.operation,
        reason: 'conflict',
        field,
        baselineTotal: row.totalRequests,
        currentTotal: stored.totalRequests,
      });
    }
  }
  for (const row of baseline.billing.adjustments.filter(inScope)) {
    const stored = adjustments.get(adjustmentKey(row));
    if (stored === undefined) {
      missing.push({
        kind: 'adjustment',
        organizationId: row.organizationId,
        month: row.month,
        id: row.id,
        reason: 'missing',
      });
      continue;
    }
    const field = adjustmentDifference(row, stored);
    if (field !== undefined) {
      // The append-only table cannot be updated, so a reused ID holding other
      // values is a conflict: reinserting would be a no-op and hide it.
      missing.push({
        kind: 'adjustment',
        organizationId: row.organizationId,
        month: row.month,
        id: row.id,
        reason: 'conflict',
        field,
      });
    }
  }
  return { blocked: missing.length > 0, missing };
}

/**
 * Reads `--baseline` when the command was given one; otherwise there is no
 * guard. Under a held fence the baseline itself must be the one captured for
 * that restore: a stale or empty file that merely parses is refused, so it
 * cannot let a write or prune proceed against a restored database.
 */
export function readSuppliedBaseline(
  path: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  database?: Pick<RestoreSourceIdentity, 'database'>,
): RestoreBaseline | undefined {
  if (path === undefined) return undefined;
  const baseline = parseRestoreBaselineText(readSafeBaselineFile(path));
  if (!restoreGuardRequired(env)) return baseline;
  // Same Restore point as the fence, or this baseline is for another restore.
  requireHeldFence(env, baseline.restorePoint);
  if (baseline.source.kind === 'live') {
    databaseSourceIdentity(env, baseline, database);
  }
  return baseline;
}

/**
 * A live baseline must name the database and Redis database the guarded
 * command is about to write to. A dump baseline has no live identity to
 * check (its scratch database is deliberately different), so it is exempt.
 */
function databaseSourceIdentity(
  env: NodeJS.ProcessEnv,
  baseline: RestoreBaseline,
  database: Pick<RestoreSourceIdentity, 'database'> | undefined,
): void {
  const databaseHost = restoreDatabaseEndpointHost(env['DATABASE_URL'] ?? '');
  let redisDatabase: number;
  let redisHost: string;
  try {
    const redisUrl = new URL(env['REDIS_URL']?.trim() ?? '');
    redisHost = redisUrl.host;
    const index = redisUrl.pathname.replace(/^\//, '');
    redisDatabase = index === '' ? 0 : Number(index);
  } catch {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'a held fence needs a configured DATABASE_URL endpoint and readable REDIS_URL to verify the baseline source',
    );
  }
  if (
    database === undefined ||
    database.database === undefined ||
    database.database.trim() === '' ||
    databaseHost === undefined ||
    !Number.isSafeInteger(redisDatabase) ||
    redisDatabase < 0 ||
    redisHost === ''
  ) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'a held fence needs a configured DATABASE_URL endpoint and readable REDIS_URL to verify the baseline source',
    );
  }
  if (
    !sameRestoreSourceIdentity(baseline.source, {
      ...database,
      databaseHost,
      redisDatabase,
      redisHost,
    })
  ) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'the supplied baseline was captured from another database, Redis database or host',
    );
  }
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
        ...(difference.field === undefined ? {} : { field: difference.field }),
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
