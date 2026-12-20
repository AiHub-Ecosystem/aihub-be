import { isRecord } from '@/common/is-record';

/**
 * The restore baseline (#2440, ADR-0265, ADR-0275): what the usage, quota,
 * Sandbox, idempotency and billing evidence looked like immediately before a
 * restore, so the restore can show what it lost. It holds no secret, request
 * body, response body or token total, and nothing here is uploaded anywhere.
 */
export const RESTORE_BASELINE_SCHEMA_VERSION = 1;

/** Bounded so one baseline stays readable and a dump cannot bloat it. */
export const RESTORE_BASELINE_LIMITS = {
  requestInventory: 1_000,
  dispatchInventory: 1_000,
  idempotencyRecords: 10_000,
  sandboxReservations: 10_000,
  billingRows: 10_000,
} as const;

export interface RestoreBaselineSource {
  /** `live` read the pre-restore state; `dump` read a scratch restore of a dump. */
  readonly kind: 'live' | 'dump';
  /** The named dump the scratch database was restored from, for `dump`. */
  readonly dump?: string;
  /** Database and host target, without credentials. */
  readonly database: string;
  /** The Redis database index the counters were read from, for `live`. */
  readonly redisDatabase?: number;
  readonly capturedAt: string;
  readonly capturedBy: string;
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
  readonly environment: string;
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
  readonly environment: string;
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
    readonly reserved: readonly RestoreSandboxReservation[];
    readonly released: readonly RestoreSandboxReservation[];
    readonly allowance: RestoreSandboxAllowance;
  };
  readonly idempotency: readonly RestoreIdempotencyRecord[];
  readonly usage: readonly RestoreUsageCount[];
  readonly billing: {
    readonly closures: readonly RestoreBillingClosure[];
    readonly adjustments: readonly RestoreBillingAdjustment[];
  };
  readonly requests: RestoreInventory<RestoreRequestInventoryRow>;
  readonly dispatchAttempts: RestoreInventory<RestoreDispatchInventoryRow>;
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

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const MONTH_DAY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function invalid(detail: string): never {
  throw new RestoreBaselineError(
    'RESTORE_BASELINE_INVALID',
    `restore baseline is invalid: ${detail}`,
  );
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(field);
  return value;
}

function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) invalid(field);
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(field);
  return value;
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(field);
  }
  return value;
}

function signed(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(field);
  return value;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    invalid(field);
  }
  return value as T;
}

function timestamp(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (!ISO_UTC.test(parsed) || Number.isNaN(Date.parse(parsed))) invalid(field);
  return parsed;
}

function month(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (!MONTH.test(parsed)) invalid(field);
  return parsed;
}

function monthDay(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (!MONTH_DAY.test(parsed)) invalid(field);
  return parsed;
}

function rows<T>(
  value: unknown,
  field: string,
  read: (entry: unknown) => T,
): readonly T[] {
  return array(value, field).map(read);
}

function inventory<T>(
  value: unknown,
  field: string,
  read: (entry: unknown) => T,
): RestoreInventory<T> {
  const entry = record(value, field);
  const total = count(entry['total'], `${field}.total`);
  const parsed = rows(entry['rows'], `${field}.rows`, read);
  if (parsed.length > total) invalid(`${field}.rows`);
  if (entry['truncated'] !== parsed.length < total) invalid(`${field}`);
  return { total, rows: parsed, truncated: parsed.length < total };
}

function source(value: unknown): RestoreBaselineSource {
  const entry = record(value, 'source');
  const kind = oneOf(entry['kind'], ['live', 'dump'] as const, 'source.kind');
  return {
    kind,
    ...(entry['dump'] === undefined
      ? {}
      : { dump: text(entry['dump'], 'source.dump') }),
    database: text(entry['database'], 'source.database'),
    ...(entry['redisDatabase'] === undefined
      ? {}
      : {
          redisDatabase: count(entry['redisDatabase'], 'source.redisDatabase'),
        }),
    capturedAt: timestamp(entry['capturedAt'], 'source.capturedAt'),
    capturedBy: text(entry['capturedBy'], 'source.capturedBy'),
  };
}

function window(value: unknown): RestoreBaselineWindow {
  const entry = record(value, 'window');
  return {
    from: timestamp(entry['from'], 'window.from'),
    to: timestamp(entry['to'], 'window.to'),
  };
}

function quotaRow(value: unknown): RestoreQuotaCounter {
  const entry = record(value, 'quota');
  return {
    organizationId: text(entry['organizationId'], 'quota.organizationId'),
    month: month(entry['month'], 'quota.month'),
    count: count(entry['count'], 'quota.count'),
  };
}

function sandboxRow(value: unknown): RestoreSandboxReservation {
  const entry = record(value, 'sandbox');
  return {
    requestId: text(entry['requestId'], 'sandbox.requestId'),
    organizationId: text(entry['organizationId'], 'sandbox.organizationId'),
    monthStart: monthDay(entry['monthStart'], 'sandbox.monthStart'),
    pool: text(entry['pool'], 'sandbox.pool'),
    status: oneOf(
      entry['status'],
      ['reserved', 'released'] as const,
      'sandbox.status',
    ),
  };
}

function allowanceRow(value: unknown): RestoreSandboxAllowance {
  const entry = record(value, 'sandbox.allowance');
  return {
    defaults: rows(entry['defaults'], 'sandbox.allowance.defaults', (item) => {
      const row = record(item, 'sandbox.allowance.defaults');
      return {
        monthStart: monthDay(row['monthStart'], 'sandbox.allowance.monthStart'),
        allowance: count(row['allowance'], 'sandbox.allowance.allowance'),
      };
    }),
    overrides: rows(
      entry['overrides'],
      'sandbox.allowance.overrides',
      (item) => {
        const row = record(item, 'sandbox.allowance.overrides');
        return {
          organizationId: text(
            row['organizationId'],
            'sandbox.allowance.overrides.organizationId',
          ),
          monthStart: monthDay(
            row['monthStart'],
            'sandbox.allowance.monthStart',
          ),
          allowance: count(row['allowance'], 'sandbox.allowance.allowance'),
        };
      },
    ),
  };
}

function idempotencyRow(value: unknown): RestoreIdempotencyRecord {
  const entry = record(value, 'idempotency');
  const keySha256 = text(entry['keySha256'], 'idempotency.keySha256');
  if (!SHA256_HEX.test(keySha256)) invalid('idempotency.keySha256');
  if (typeof entry['organizationId'] !== 'string') {
    invalid('idempotency.organizationId');
  }
  return {
    operation: text(entry['operation'], 'idempotency.operation'),
    organizationId: entry['organizationId'],
    actorScope:
      typeof entry['actorScope'] === 'string'
        ? entry['actorScope']
        : invalid('idempotency.actorScope'),
    keySha256,
    state: oneOf(
      entry['state'],
      ['pending', 'completed', 'failed'] as const,
      'idempotency.state',
    ),
    expiresAt: timestamp(entry['expiresAt'], 'idempotency.expiresAt'),
  };
}

function usageRow(value: unknown): RestoreUsageCount {
  const entry = record(value, 'usage');
  return {
    organizationId: text(entry['organizationId'], 'usage.organizationId'),
    operation: text(entry['operation'], 'usage.operation'),
    month: month(entry['month'], 'usage.month'),
    success: count(entry['success'], 'usage.success'),
    billable: count(entry['billable'], 'usage.billable'),
  };
}

function closureRow(value: unknown): RestoreBillingClosure {
  const entry = record(value, 'billing.closures');
  return {
    organizationId: text(
      entry['organizationId'],
      'billing.closures.organizationId',
    ),
    month: month(entry['month'], 'billing.closures.month'),
    operation: text(entry['operation'], 'billing.closures.operation'),
    billableRequests: count(
      entry['billableRequests'],
      'billing.closures.billableRequests',
    ),
    adjustmentRequests: signed(
      entry['adjustmentRequests'],
      'billing.closures.adjustmentRequests',
    ),
    totalRequests: signed(
      entry['totalRequests'],
      'billing.closures.totalRequests',
    ),
    closedBy: text(entry['closedBy'], 'billing.closures.closedBy'),
    actorSource: text(entry['actorSource'], 'billing.closures.actorSource'),
    closedAt: timestamp(entry['closedAt'], 'billing.closures.closedAt'),
  };
}

function adjustmentRow(value: unknown): RestoreBillingAdjustment {
  const entry = record(value, 'billing.adjustments');
  if (!('corrects' in entry)) invalid('billing.adjustments.corrects');
  return {
    id: text(entry['id'], 'billing.adjustments.id'),
    organizationId: text(
      entry['organizationId'],
      'billing.adjustments.organizationId',
    ),
    month: month(entry['month'], 'billing.adjustments.month'),
    operation: text(entry['operation'], 'billing.adjustments.operation'),
    requests: signed(entry['requests'], 'billing.adjustments.requests'),
    reason: text(entry['reason'], 'billing.adjustments.reason'),
    corrects: entry['corrects'],
    actor: text(entry['actor'], 'billing.adjustments.actor'),
    actorSource: text(entry['actorSource'], 'billing.adjustments.actorSource'),
    createdAt: timestamp(entry['createdAt'], 'billing.adjustments.createdAt'),
  };
}

function requestRow(value: unknown): RestoreRequestInventoryRow {
  const entry = record(value, 'requests');
  return {
    requestId: text(entry['requestId'], 'requests.requestId'),
    organizationId: text(entry['organizationId'], 'requests.organizationId'),
    operation: text(entry['operation'], 'requests.operation'),
    environment: text(entry['environment'], 'requests.environment'),
    outcome: text(entry['outcome'], 'requests.outcome'),
    billableRequests: count(
      entry['billableRequests'],
      'requests.billableRequests',
    ),
    createdAt: timestamp(entry['createdAt'], 'requests.createdAt'),
  };
}

function dispatchRow(value: unknown): RestoreDispatchInventoryRow {
  const entry = record(value, 'dispatchAttempts');
  return {
    attemptId: text(entry['attemptId'], 'dispatchAttempts.attemptId'),
    requestId: text(entry['requestId'], 'dispatchAttempts.requestId'),
    organizationId: text(
      entry['organizationId'],
      'dispatchAttempts.organizationId',
    ),
    operation: text(entry['operation'], 'dispatchAttempts.operation'),
    environment: text(entry['environment'], 'dispatchAttempts.environment'),
    outcome:
      entry['outcome'] === null
        ? null
        : text(entry['outcome'], 'dispatchAttempts.outcome'),
    createdAt: timestamp(entry['createdAt'], 'dispatchAttempts.createdAt'),
  };
}

/**
 * Reads a baseline document back, refusing a different schema version, a
 * malformed section or a truncated file. Every section is required, so a
 * missing one fails instead of reading as empty evidence.
 */
export function parseRestoreBaseline(value: unknown): RestoreBaseline {
  const entry = record(value, 'document');
  const version = entry['schemaVersion'];
  if (typeof version !== 'number' || !Number.isSafeInteger(version)) {
    invalid('schemaVersion');
  }
  if (version !== RESTORE_BASELINE_SCHEMA_VERSION) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_SCHEMA_UNSUPPORTED',
      `restore baseline schema version ${String(version)} is not supported`,
    );
  }
  const sandbox = record(entry['sandbox'], 'sandbox');
  const billing = record(entry['billing'], 'billing');
  return {
    schemaVersion: version,
    source: source(entry['source']),
    restorePoint: timestamp(entry['restorePoint'], 'restorePoint'),
    window: window(entry['window']),
    quota: rows(entry['quota'], 'quota', quotaRow),
    sandbox: {
      reserved: rows(sandbox['reserved'], 'sandbox.reserved', sandboxRow),
      released: rows(sandbox['released'], 'sandbox.released', sandboxRow),
      allowance: allowanceRow(sandbox['allowance']),
    },
    idempotency: rows(entry['idempotency'], 'idempotency', idempotencyRow),
    usage: rows(entry['usage'], 'usage', usageRow),
    billing: {
      closures: rows(billing['closures'], 'billing.closures', closureRow),
      adjustments: rows(
        billing['adjustments'],
        'billing.adjustments',
        adjustmentRow,
      ),
    },
    requests: inventory(entry['requests'], 'requests', requestRow),
    dispatchAttempts: inventory(
      entry['dispatchAttempts'],
      'dispatchAttempts',
      dispatchRow,
    ),
  };
}

/** Reads a baseline file's text, refusing a JSON document cut short. */
export function parseRestoreBaselineText(content: string): RestoreBaseline {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'restore baseline is invalid: not a complete JSON document',
    );
  }
  return parseRestoreBaseline(value);
}

/**
 * The affected window: the Restore point (where evidence may be lost) up to
 * the capture moment. The Restore point errs early, like the dump name it
 * comes from.
 */
export function windowFromRestorePoint(
  restorePoint: string,
  capturedAt: string,
): RestoreBaselineWindow {
  if (Date.parse(restorePoint) > Date.parse(capturedAt)) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'the Restore point is after the capture moment',
    );
  }
  return { from: restorePoint, to: capturedAt };
}
