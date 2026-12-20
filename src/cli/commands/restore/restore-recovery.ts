import type {
  RestoreBaseline,
  RestoreDispatchInventoryRow,
  RestoreIdempotencyRecord,
  RestoreRequestInventoryRow,
  RestoreUsageCount,
} from './restore-baseline';
import type { RestoreBaselineGuardCurrent } from './restore-guard';
/**
 * What the restore lost, kind by kind (#2440, ADR-0275). A comparison never
 * reads a lost value as zero: a missing row is `unknown`, and only the
 * outcomes below say what apply may do about it.
 */

export interface RestoreQuotaComparison {
  readonly organizationId: string;
  readonly month: string;
  readonly baseline: number;
  readonly current: number | null;
  readonly outcome: 'preserved' | 'missing' | 'lower';
}

export function compareQuota(
  baseline: RestoreBaseline,
  current: ReadonlyMap<string, number | null>,
): readonly RestoreQuotaComparison[] {
  return baseline.quota.map((row) => {
    const value = current.get(`${row.organizationId}:${row.month}`);
    const observed = value === undefined ? null : value;
    return {
      organizationId: row.organizationId,
      month: row.month,
      baseline: row.count,
      current: observed,
      outcome:
        observed === null
          ? 'missing'
          : observed >= row.count
            ? 'preserved'
            : 'lower',
    };
  });
}

export interface RestoreSandboxComparison {
  readonly kind:
    | 'missing_reservation'
    | 'resurrected_released'
    | 'released_after_reserved'
    | 'missing_allowance_default'
    | 'missing_allowance_override'
    | 'allowance_conflict'
    | 'allowance_lowered'
    | 'allowance_unreadable'
    | 'shared_limit_exceeded'
    | 'organization_limit_exceeded';
  readonly requestId?: string;
  readonly organizationId?: string;
  readonly monthStart?: string;
  readonly baseline?: number;
  readonly current?: number;
}

export interface RestoreSandboxCurrent {
  readonly reserved: ReadonlySet<string>;
  readonly released: ReadonlySet<string>;
  readonly defaults: ReadonlyMap<string, number>;
  readonly overrides: ReadonlyMap<string, number>;
  /** Admission-seam conflicts the store already read. */
  readonly allowance?: readonly RestoreSandboxComparison[];
}

export function compareSandbox(
  baseline: RestoreBaseline,
  current: RestoreSandboxCurrent,
): readonly RestoreSandboxComparison[] {
  const differences: RestoreSandboxComparison[] = [
    ...(current.allowance ?? []),
  ];
  for (const row of baseline.sandbox.reserved.rows) {
    // A reserved unit that now reads released is still treated as held: the
    // baseline proves it was reserved, so the conservative recovery restores
    // it (the insert-if-absent reuses the row's month and pool).
    if (
      !current.reserved.has(row.requestId) &&
      !current.released.has(row.requestId)
    ) {
      differences.push({
        kind: 'missing_reservation',
        requestId: row.requestId,
        organizationId: row.organizationId,
        monthStart: row.monthStart,
      });
    } else if (
      !current.reserved.has(row.requestId) &&
      current.released.has(row.requestId)
    ) {
      differences.push({
        kind: 'released_after_reserved',
        requestId: row.requestId,
        organizationId: row.organizationId,
        monthStart: row.monthStart,
      });
    }
  }
  // A released unit the restore brought back reserved is never released
  // automatically: the Organization may already have spent it.
  for (const row of baseline.sandbox.released.rows) {
    if (current.reserved.has(row.requestId)) {
      differences.push({
        kind: 'resurrected_released',
        requestId: row.requestId,
        organizationId: row.organizationId,
        monthStart: row.monthStart,
      });
    }
  }
  for (const row of baseline.sandbox.allowance.defaults) {
    const value = current.defaults.get(row.monthStart);
    if (value === undefined) {
      differences.push({
        kind: 'missing_allowance_default',
        monthStart: row.monthStart,
        baseline: row.allowance,
      });
    } else if (value !== row.allowance) {
      differences.push({
        kind: 'allowance_conflict',
        monthStart: row.monthStart,
        baseline: row.allowance,
        current: value,
      });
    }
  }
  for (const row of baseline.sandbox.allowance.overrides) {
    const value = current.overrides.get(
      `${row.organizationId}:${row.monthStart}`,
    );
    if (value === undefined) {
      differences.push({
        kind: 'missing_allowance_override',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
        baseline: row.allowance,
      });
    } else if (value !== row.allowance) {
      differences.push({
        kind: 'allowance_conflict',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
        baseline: row.allowance,
        current: value,
      });
    }
  }
  return differences;
}

export type RestoreIdempotencyOutcome =
  /** Apply may write a non-dispatch tombstone: expired and still pending. */
  | 'expired_pending'
  /** Never touched: the request may still be running. */
  | 'unexpired_pending'
  /** Never rewritten: a replay is preserved, a lost result stays unknown. */
  | 'state_changed'
  /**
   * The baseline had a pending row and the restored record is completed: the
   * provider result landed after the snapshot. Shown as unknown, never
   * recreated, and a replay of it is preserved.
   */
  | 'completed_after_snapshot'
  /** Unknown: the row is gone, so a retry may dispatch again. */
  | 'missing';

export interface RestoreIdempotencyComparison {
  readonly record: RestoreIdempotencyRecord;
  readonly currentState: 'pending' | 'completed' | 'failed' | null;
  readonly outcome: RestoreIdempotencyOutcome;
}

export function idempotencyIdentity(record: {
  readonly operation: string;
  readonly organizationId: string;
  readonly actorScope: string;
  readonly keySha256: string;
}): string {
  return [
    record.organizationId,
    record.operation,
    record.actorScope,
    record.keySha256,
  ].join('\u0000');
}

export function compareIdempotency(
  baseline: RestoreBaseline,
  current: ReadonlyMap<
    string,
    {
      readonly state: 'pending' | 'completed' | 'failed';
      readonly expiresAt: Date;
    }
  >,
  now: Date,
): readonly RestoreIdempotencyComparison[] {
  return baseline.idempotency.rows.map((record) => {
    const row = current.get(idempotencyIdentity(record));
    if (row === undefined) {
      return { record, currentState: null, outcome: 'missing' };
    }
    if (record.state === 'pending' && row.state === 'completed') {
      return {
        record,
        currentState: row.state,
        outcome: 'completed_after_snapshot',
      };
    }
    if (record.state !== 'pending' || row.state !== 'pending') {
      return {
        record,
        currentState: row.state,
        outcome: 'state_changed',
      };
    }
    return {
      record,
      currentState: row.state,
      outcome:
        row.expiresAt.getTime() <= now.getTime()
          ? 'expired_pending'
          : 'unexpired_pending',
    };
  });
}

export interface RestoreUsageGap {
  readonly organizationId: string;
  readonly operation: string;
  readonly month: string;
  readonly baselineSuccess: number;
  /** `null` is an unknown aggregate, never zero: the baseline had rows. */
  readonly currentSuccess: number | null;
  readonly baselineBillable: number;
  readonly currentBillable: number | null;
}

export function compareUsage(
  baseline: RestoreBaseline,
  current: readonly RestoreUsageCount[],
): readonly RestoreUsageGap[] {
  const byKey = new Map(
    current.map((row) => [
      `${row.organizationId}\u0000${row.operation}\u0000${row.month}`,
      row,
    ]),
  );
  const gaps: RestoreUsageGap[] = [];
  for (const row of baseline.usage) {
    const now = byKey.get(
      `${row.organizationId}\u0000${row.operation}\u0000${row.month}`,
    );
    // The baseline proves this aggregate existed, so an absent current one is
    // unknown, not a zero count: aggregate equality cannot prove absence.
    if (
      now === undefined ||
      now.success < row.success ||
      now.billable < row.billable
    ) {
      gaps.push({
        organizationId: row.organizationId,
        operation: row.operation,
        month: row.month,
        baselineSuccess: row.success,
        currentSuccess: now?.success ?? null,
        baselineBillable: row.billable,
        currentBillable: now?.billable ?? null,
      });
    }
  }
  return gaps;
}

/**
 * Request and dispatch rows the baseline holds and the restore lost. The
 * inventory is bounded: a truncated baseline proves presence only, so the
 * caller reports that the count beyond the limit is unknown, not zero.
 */
export interface RestoreInventoryGap {
  readonly kind: 'request' | 'dispatch';
  readonly id: string;
  readonly organizationId: string;
  readonly operation: string;
  readonly createdAt: string;
}

export function compareInventory(
  baseline: RestoreBaseline,
  current: {
    readonly requests: ReadonlySet<string>;
    readonly dispatchAttempts: ReadonlySet<string>;
  },
): {
  readonly gaps: readonly RestoreInventoryGap[];
  readonly unknownCounts: {
    readonly requests: number;
    readonly dispatchAttempts: number;
  };
} {
  const gaps: RestoreInventoryGap[] = [];
  const requestGap = baseline.requests.rows.filter(
    (row: RestoreRequestInventoryRow) => !current.requests.has(row.requestId),
  );
  for (const row of requestGap) {
    gaps.push({
      kind: 'request',
      id: row.requestId,
      organizationId: row.organizationId,
      operation: row.operation,
      createdAt: row.createdAt,
    });
  }
  const dispatchGap = baseline.dispatchAttempts.rows.filter(
    (row: RestoreDispatchInventoryRow) =>
      !current.dispatchAttempts.has(row.attemptId),
  );
  for (const row of dispatchGap) {
    gaps.push({
      kind: 'dispatch',
      id: row.attemptId,
      organizationId: row.organizationId,
      operation: row.operation,
      createdAt: row.createdAt,
    });
  }
  return {
    gaps,
    unknownCounts: {
      requests: baseline.requests.truncated
        ? Math.max(0, baseline.requests.total - baseline.requests.rows.length)
        : 0,
      dispatchAttempts: baseline.dispatchAttempts.truncated
        ? Math.max(
            0,
            baseline.dispatchAttempts.total -
              baseline.dispatchAttempts.rows.length,
          )
        : 0,
    },
  };
}

export interface RestoreBillingComparison {
  readonly missing: readonly {
    readonly kind: 'closure' | 'adjustment';
    readonly organizationId: string;
    readonly month: string;
    readonly operation?: string;
    readonly id?: string;
    readonly reason?: 'missing' | 'conflict';
  }[];
  readonly closureDifferences: readonly {
    readonly organizationId: string;
    readonly month: string;
    readonly operation: string;
    readonly baselineTotal: number;
    readonly currentTotal: number;
  }[];
}

/** Baseline billing rows this database lost, or closed with another total. */
export function compareBilling(
  baseline: RestoreBaseline,
  current: RestoreBaselineGuardCurrent & {
    readonly closureTotals: ReadonlyMap<string, number>;
  },
): RestoreBillingComparison {
  const closures = new Set(
    current.closures.map(
      (row) => `${row.organizationId}\u0000${row.month}\u0000${row.operation}`,
    ),
  );
  const adjustments = new Set(
    current.adjustments.map(
      (row) => `${row.id}\u0000${row.organizationId}\u0000${row.month}`,
    ),
  );
  const missing: RestoreBillingComparison['missing'][number][] = [];
  const closureDifferences: RestoreBillingComparison['closureDifferences'][number][] =
    [];
  for (const row of baseline.billing.closures) {
    const key = `${row.organizationId}\u0000${row.month}\u0000${row.operation}`;
    if (!closures.has(key)) {
      missing.push({
        kind: 'closure',
        organizationId: row.organizationId,
        month: row.month,
        operation: row.operation,
        reason: 'missing',
      });
      continue;
    }
    const stored = current.closureTotals.get(key);
    if (stored !== undefined && stored !== row.totalRequests) {
      closureDifferences.push({
        organizationId: row.organizationId,
        month: row.month,
        operation: row.operation,
        baselineTotal: row.totalRequests,
        currentTotal: stored,
      });
    }
  }
  for (const row of baseline.billing.adjustments) {
    if (
      !adjustments.has(`${row.id}\u0000${row.organizationId}\u0000${row.month}`)
    ) {
      missing.push({
        kind: 'adjustment',
        organizationId: row.organizationId,
        month: row.month,
        id: row.id,
        reason: 'missing',
      });
    }
  }
  return { missing, closureDifferences };
}
