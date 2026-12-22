import type {
  RestoreBaseline,
  RestoreDispatchInventoryRow,
  RestoreIdempotencyRecord,
  RestoreRequestInventoryRow,
  RestoreUsageCount,
} from './restore-baseline';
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

/**
 * The admission-seam conflicts of one baseline's effective allowance: a
 * consumed count that went down, an over-limit month, a changed policy, or an
 * Organization the capture could not read. `read` returns null when the policy
 * is unreadable, which is an explicit unknown, never a default.
 */
export async function compareAllowance(
  baseline: RestoreBaseline,
  monthStart: Date,
  read: (
    organizationId: string,
    monthStart: Date,
  ) => Promise<{
    readonly monthlyLimit: number;
    readonly reserved: number;
    readonly sharedMonthlyLimit: number;
    readonly sharedReserved: number;
  } | null>,
): Promise<readonly RestoreSandboxComparison[]> {
  const conflicts: RestoreSandboxComparison[] = [];
  for (const row of baseline.sandbox.allowance.effective) {
    const now = await read(row.organizationId, monthStart);
    if (now === null) {
      conflicts.push({
        kind: 'allowance_unreadable',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
      });
      continue;
    }
    if (
      now.reserved < row.reserved ||
      now.sharedReserved < row.sharedReserved
    ) {
      conflicts.push({
        kind: 'allowance_lowered',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
        baseline: row.reserved,
        current: now.reserved,
      });
    }
    if (now.sharedReserved > now.sharedMonthlyLimit) {
      conflicts.push({
        kind: 'shared_limit_exceeded',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
        baseline: now.sharedMonthlyLimit,
        current: now.sharedReserved,
      });
    }
    if (now.reserved > now.monthlyLimit) {
      conflicts.push({
        kind: 'organization_limit_exceeded',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
        baseline: now.monthlyLimit,
        current: now.reserved,
      });
    }
    // A changed policy is a reconciliation item: admission must not resume on
    // a limit the baseline never recorded.
    if (now.monthlyLimit !== row.monthlyLimit) {
      conflicts.push({
        kind: 'allowance_limit_changed',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
        baseline: row.monthlyLimit,
        current: now.monthlyLimit,
      });
    }
    if (now.sharedMonthlyLimit !== row.sharedMonthlyLimit) {
      conflicts.push({
        kind: 'shared_limit_changed',
        organizationId: row.organizationId,
        monthStart: row.monthStart,
        baseline: row.sharedMonthlyLimit,
        current: now.sharedMonthlyLimit,
      });
    }
  }
  // Organizations the capture could not read are still unknown, and one that
  // reads now is not a reason to clear them.
  for (const organizationId of baseline.sandbox.allowance.unreadable ?? []) {
    conflicts.push({
      kind: 'allowance_unreadable',
      organizationId,
      monthStart: monthStart.toISOString().slice(0, 10),
    });
  }
  return conflicts;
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
    | 'organization_limit_exceeded'
    | 'allowance_limit_changed'
    | 'shared_limit_changed'
    | 'reservation_conflict';
  readonly requestId?: string;
  readonly organizationId?: string;
  readonly monthStart?: string;
  readonly baseline?: number;
  readonly current?: number;
}

export interface RestoreSandboxReservationIdentity {
  readonly organizationId: string;
  readonly apiKeyId?: string | null;
  readonly monthStart: string;
  readonly pool: string;
  readonly status: 'reserved' | 'released';
}

export interface RestoreSandboxCurrent {
  /** Every surviving reservation by request id, with its full identity. */
  readonly reservations: ReadonlyMap<string, RestoreSandboxReservationIdentity>;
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
  // A same-request row with another Organization, key, month or pool is a
  // wrong row, not the unit the baseline proves: it is reported and never
  // overwritten, and it gets no apply step. A status difference is not a
  // wrong row: the branches below keep it as its own distinct unknown.
  const conflicting = (requestId: string): boolean => {
    const row = current.reservations.get(requestId);
    const baselineRow = [
      ...baseline.sandbox.reserved.rows,
      ...baseline.sandbox.released.rows,
    ].find((entry) => entry.requestId === requestId);
    if (row === undefined || baselineRow === undefined) return false;
    if (
      row.organizationId === baselineRow.organizationId &&
      (baselineRow.apiKeyId === undefined ||
        row.apiKeyId === baselineRow.apiKeyId) &&
      row.monthStart === baselineRow.monthStart &&
      row.pool === baselineRow.pool
    ) {
      return false;
    }
    differences.push({
      kind: 'reservation_conflict',
      requestId,
      organizationId: row.organizationId,
      monthStart: row.monthStart,
    });
    return true;
  };
  for (const row of baseline.sandbox.reserved.rows) {
    if (conflicting(row.requestId)) continue;
    const currentRow = current.reservations.get(row.requestId);
    // A reserved unit that now reads released is still treated as held: the
    // baseline proves it was reserved, so the conservative recovery restores
    // it (the insert-if-absent reuses the row's month and pool).
    if (currentRow === undefined) {
      differences.push({
        kind: 'missing_reservation',
        requestId: row.requestId,
        organizationId: row.organizationId,
        monthStart: row.monthStart,
      });
    } else if (currentRow.status === 'released') {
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
    if (conflicting(row.requestId)) continue;
    if (current.reservations.get(row.requestId)?.status === 'reserved') {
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
  /**
   * Pending but with another expiry than the baseline's: the evidence itself
   * changed, so it is unknown and no apply step is planned.
   */
  | 'expiry_changed'
  /** Never rewritten: a replay is preserved, a lost result stays unknown. */
  | 'state_changed'
  /** The same decisive state survived: nothing to report. */
  | 'unchanged'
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

/**
 * The one identity of an idempotency row: Organization, operation, actor
 * scope and key hash, NUL-joined. NUL cannot occur in any of the fields, so
 * the identity never collides the way a colon-joined one could; every label,
 * comparison map and settled-row filter builds on it.
 */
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

/** The persisted step label of an idempotency effect; internal, never emitted. */
export function idempotencyStepLabel(record: {
  readonly operation: string;
  readonly organizationId: string;
  readonly actorScope: string;
  readonly keySha256: string;
}): string {
  return `idempotency:${idempotencyIdentity(record)}`;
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
    if (row.expiresAt.getTime() !== Date.parse(record.expiresAt)) {
      return {
        record,
        currentState: row.state,
        outcome: 'expiry_changed',
      };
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
        // Equal surviving states are quiet: nothing was lost or changed.
        outcome: row.state === record.state ? 'unchanged' : 'state_changed',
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
