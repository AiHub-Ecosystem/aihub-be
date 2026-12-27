/**
 * The restore baseline (#2440, ADR-0265, ADR-0275): what the usage, quota,
 * Sandbox, idempotency and billing evidence looked like immediately before a
 * restore, so the restore can show what it lost. It holds no secret, request
 * body, response body or token total, and nothing here is uploaded anywhere.
 */
export const RESTORE_BASELINE_SCHEMA_VERSION = 1;

/** Bounded so one baseline stays readable and a dump cannot bloat it. */
export const RESTORE_BASELINE_LIMITS = {
  quotaCounters: 10_000,
  usageGroups: 10_000,
  requestInventory: 1_000,
  dispatchInventory: 1_000,
  idempotencyRecords: 10_000,
  sandboxReservations: 10_000,
  allowanceDefaults: 1_000,
  allowanceOverrides: 1_000,
  allowanceEffective: 1_000,
  billingRows: 10_000,
} as const;

/**
 * The bounded sections of captured evidence and their limits. Returns the
 * first section over its bound, or undefined. Capture refuses rather than
 * writing a file the parser would later reject: a truncated section would
 * need an explicit unknown tail, and silently dropping rows is not allowed.
 */
export function overBoundEvidence(
  evidence: Pick<
    RestoreBaseline,
    'quota' | 'sandbox' | 'idempotency' | 'usage' | 'billing'
  >,
): string | undefined {
  const checks: readonly (readonly [string, number, number])[] = [
    ['quota', evidence.quota.length, RESTORE_BASELINE_LIMITS.quotaCounters],
    [
      'sandbox.reserved',
      evidence.sandbox.reserved.rows.length,
      RESTORE_BASELINE_LIMITS.sandboxReservations,
    ],
    [
      'sandbox.released',
      evidence.sandbox.released.rows.length,
      RESTORE_BASELINE_LIMITS.sandboxReservations,
    ],
    [
      'sandbox.allowance.defaults',
      evidence.sandbox.allowance.defaults.length,
      RESTORE_BASELINE_LIMITS.allowanceDefaults,
    ],
    [
      'sandbox.allowance.overrides',
      evidence.sandbox.allowance.overrides.length,
      RESTORE_BASELINE_LIMITS.allowanceOverrides,
    ],
    [
      'sandbox.allowance.effective',
      evidence.sandbox.allowance.effective.length,
      RESTORE_BASELINE_LIMITS.allowanceEffective,
    ],
    [
      'idempotency',
      evidence.idempotency.rows.length,
      RESTORE_BASELINE_LIMITS.idempotencyRecords,
    ],
    ['usage', evidence.usage.length, RESTORE_BASELINE_LIMITS.usageGroups],
    [
      'billing.closures',
      evidence.billing.closures.length,
      RESTORE_BASELINE_LIMITS.billingRows,
    ],
    [
      'billing.adjustments',
      evidence.billing.adjustments.length,
      RESTORE_BASELINE_LIMITS.billingRows,
    ],
  ];
  const over = checks.find(([, actual, limit]) => actual > limit);
  return over === undefined
    ? undefined
    : `${over[0]} holds ${String(over[1])} rows, over its bound of ${String(over[2])}`;
}

export interface RestoreBaselineSource {
  /** `live` read the pre-restore state; `dump` read a scratch restore of a dump. */
  readonly kind: 'live' | 'dump';
  /** The named dump the scratch database was restored from, for `dump`. */
  readonly dump?: string;
  /** Database and host target, without credentials. */
  readonly database: string;
  /** The configured PostgreSQL endpoint used to read the evidence. */
  readonly databaseHost?: string;
  /** The Redis database index the counters were read from, for `live`. */
  readonly redisDatabase?: number;
  /** The Redis host the counters were read from, without credentials. */
  readonly redisHost?: string;
  readonly capturedAt: string;
  readonly capturedBy: string;
}

/** Required identity dimensions when checking a live baseline's source. */
export interface RestoreSourceIdentity {
  readonly database: string | undefined;
  readonly databaseHost: string | undefined;
  readonly redisDatabase: number | undefined;
  readonly redisHost: string | undefined;
}

/** The configured PostgreSQL endpoint, without credentials. */
export function restoreDatabaseEndpointHost(
  databaseUrl: string,
): string | undefined {
  try {
    const host = new URL(databaseUrl.trim()).host;
    return host === '' ? undefined : host;
  } catch {
    return undefined;
  }
}

export function sameRestoreSourceIdentity(
  source: RestoreBaselineSource,
  current: RestoreSourceIdentity,
): boolean {
  return (
    current.database !== undefined &&
    current.databaseHost !== undefined &&
    current.redisDatabase !== undefined &&
    current.redisHost !== undefined &&
    source.database === current.database &&
    source.databaseHost !== undefined &&
    source.databaseHost === current.databaseHost &&
    source.redisDatabase !== undefined &&
    source.redisDatabase === current.redisDatabase &&
    source.redisHost !== undefined &&
    source.redisHost === current.redisHost
  );
}

export interface RestoreBaselineWindow {
  /** The Restore point: evidence at or after it may be lost. */
  readonly from: string;
  /** The capture moment: the evidence window ends here. */
  readonly to: string;
}

export interface RestoreQuotaCounter {
  readonly organizationId: string;
  readonly month: string;
  readonly count: number;
}

export interface RestoreSandboxReservation {
  readonly requestId: string;
  readonly organizationId: string;
  /** Absent only in baselines captured before trial reservations retained key identity. */
  readonly apiKeyId?: string | null;
  readonly monthStart: string;
  readonly pool: string;
  readonly status: 'reserved' | 'released';
}

/** The persisted allowance policy a restore can roll back to an older month. */
export interface RestoreSandboxAllowance {
  readonly defaults: readonly {
    readonly monthStart: string;
    readonly allowance: number;
  }[];
  readonly overrides: readonly {
    readonly organizationId: string;
    readonly monthStart: string;
    readonly allowance: number;
  }[];
}

export interface RestoreIdempotencyRecord {
  readonly operation: string;
  /** Empty for an Account Idempotency Scope, which names no Organization. */
  readonly organizationId: string;
  readonly actorScope: string;
  /** SHA-256 of the key, hex: the key itself is never kept. */
  readonly keySha256: string;
  readonly state: 'pending' | 'completed' | 'failed';
  readonly expiresAt: string;
}

export interface RestoreUsageCount {
  readonly organizationId: string;
  readonly operation: string;
  readonly month: string;
  readonly success: number;
  readonly billable: number;
}

export interface RestoreBillingClosure {
  readonly organizationId: string;
  readonly month: string;
  readonly operation: string;
  readonly billableRequests: number;
  readonly adjustmentRequests: number;
  readonly totalRequests: number;
  readonly closedBy: string;
  readonly actorSource: string;
  readonly closedAt: string;
}

export interface RestoreBillingAdjustment {
  readonly id: string;
  readonly organizationId: string;
  readonly month: string;
  readonly operation: string;
  readonly requests: number;
  readonly reason: string;
  readonly corrects: unknown;
  readonly actor: string;
  readonly actorSource: string;
  readonly createdAt: string;
}

/** One surviving request row, identified without its body or token totals. */
export interface RestoreRequestInventoryRow {
  readonly requestId: string;
  readonly organizationId: string;
  readonly operation: string;
  readonly environment: AihubEnvironment;
  readonly outcome: string;
  readonly billableRequests: number;
  readonly createdAt: string;
}

/** One surviving dispatch attempt, identified without its payload. */
export interface RestoreDispatchInventoryRow {
  readonly attemptId: string;
  readonly requestId: string;
  readonly organizationId: string;
  readonly operation: string;
  readonly environment: AihubEnvironment;
  readonly outcome: string | null;
  readonly createdAt: string;
}

/**
 * A count that may be incomplete: the inventory keeps at most its limit, so it
 * proves presence for the rows it holds and never absence beyond them.
 */
export interface RestoreInventory<T> {
  readonly total: number;
  readonly rows: readonly T[];
  readonly truncated: boolean;
}

export interface RestoreBaseline {
  readonly schemaVersion: number;
  readonly source: RestoreBaselineSource;
  readonly restorePoint: string;
  readonly window: RestoreBaselineWindow;
  readonly quota: readonly RestoreQuotaCounter[];
  readonly sandbox: {
    /** Bounded with its total: rows beyond the bound are unknown, not absent. */
    readonly reserved: RestoreInventory<RestoreSandboxReservation>;
    readonly released: RestoreInventory<RestoreSandboxReservation>;
    readonly allowance: RestoreAllowanceEvidence;
  };
  readonly idempotency: RestoreInventory<RestoreIdempotencyRecord>;
  readonly usage: readonly RestoreUsageCount[];
  readonly billing: {
    readonly closures: readonly RestoreBillingClosure[];
    readonly adjustments: readonly RestoreBillingAdjustment[];
  };
  readonly requests: RestoreInventory<RestoreRequestInventoryRow>;
  readonly dispatchAttempts: RestoreInventory<RestoreDispatchInventoryRow>;
  /** Apply outcomes and the operator's waivers, so a rerun can resume. */
  readonly operational?: RestoreOperationalEvidence;
  /**
   * Evidence the capturing source could not provide (a dump has no Redis).
   * Each is reported as unknown by check and apply, never as an empty section.
   */
  readonly unavailable?: readonly string[];
}

/** The effective allowance and consumed Sandbox counts at capture time. */
export interface RestoreAllowanceEvidence {
  readonly defaults: RestoreSandboxAllowance['defaults'];
  readonly overrides: RestoreSandboxAllowance['overrides'];
  /** One entry per Organization with reservations. */
  readonly effective: readonly {
    readonly organizationId: string;
    readonly monthStart: string;
    readonly monthlyLimit: number;
    readonly reserved: number;
    readonly sharedMonthlyLimit: number;
    readonly sharedReserved: number;
  }[];
  /**
   * Organizations whose allowance could not be read at capture. They are an
   * explicit unknown: the gate must not clear as if they had no policy.
   */
  readonly unreadable?: readonly string[];
}

/**
 * A waiver is an explicit operational decision: it clears a gate obligation
 * by recording actor, reason and admission policy, and never creates
 * recovery evidence. Applied step labels record progress; retries still
 * compare database and Redis effects with their current state.
 */
export interface RestoreOperationalEvidence {
  readonly appliedSteps?: readonly string[];
  readonly waivers?: readonly {
    readonly unknown: string;
    readonly actor: string;
    readonly reason: string;
    readonly admissionPolicy: string;
    readonly at: string;
  }[];
}

export type RestoreBaselineErrorCode =
  | 'RESTORE_BASELINE_INVALID'
  | 'RESTORE_BASELINE_SCHEMA_UNSUPPORTED'
  | 'RESTORE_BASELINE_PATH_UNSAFE'
  | 'RESTORE_BASELINE_IO_FAILED';

export class RestoreBaselineError extends Error {
  constructor(
    readonly code: RestoreBaselineErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RestoreBaselineError';
  }
}
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
