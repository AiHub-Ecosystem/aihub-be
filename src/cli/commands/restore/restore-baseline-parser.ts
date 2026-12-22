import {
  RESTORE_BASELINE_LIMITS,
  RESTORE_BASELINE_SCHEMA_VERSION,
  type RestoreBaseline,
  RestoreBaselineError,
  type RestoreBaselineSource,
  type RestoreBaselineWindow,
} from './restore-baseline';
import {
  boundedRows,
  count,
  invalid,
  inventory,
  oneOf,
  record,
  rows,
  text,
  timestamp,
} from './restore-baseline-fields';
import {
  adjustmentRow,
  allowanceRow,
  closureRow,
  dispatchRow,
  idempotencyRow,
  operationalEntry,
  quotaRow,
  requestRow,
  sandboxRow,
  usageRow,
} from './restore-baseline-rows';

function source(value: unknown): RestoreBaselineSource {
  const entry = record(value, 'source');
  const kind = oneOf(entry['kind'], ['live', 'dump'] as const, 'source.kind');
  // A dump source is only honest when it names the dump it read, and a live
  // source never claims one (#2440).
  if (kind === 'dump') {
    if (text(entry['dump'], 'source.dump').trim() === '') {
      invalid('source.dump');
    }
  }
  if (kind === 'live' && entry['dump'] !== undefined) {
    invalid('source.dump');
  }
  return {
    kind,
    ...(entry['dump'] === undefined
      ? {}
      : { dump: text(entry['dump'], 'source.dump') }),
    database: text(entry['database'], 'source.database'),
    ...(entry['databaseHost'] === undefined
      ? {}
      : { databaseHost: text(entry['databaseHost'], 'source.databaseHost') }),
    ...(entry['redisDatabase'] === undefined
      ? {}
      : {
          redisDatabase: count(entry['redisDatabase'], 'source.redisDatabase'),
        }),
    ...(entry['redisHost'] === undefined
      ? {}
      : { redisHost: text(entry['redisHost'], 'source.redisHost') }),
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

/** The window is exactly the fenced lost window: Restore point to capture. */
function boundedWindow(
  value: unknown,
  restorePoint: string,
): RestoreBaselineWindow {
  const parsed = window(value);
  if (Date.parse(parsed.from) !== Date.parse(restorePoint)) {
    invalid('window.from');
  }
  if (Date.parse(parsed.from) > Date.parse(parsed.to)) {
    invalid('window.to');
  }
  return parsed;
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
  const restorePoint = timestamp(entry['restorePoint'], 'restorePoint');
  const sandbox = record(entry['sandbox'], 'sandbox');
  const billing = record(entry['billing'], 'billing');
  return {
    schemaVersion: version,
    source: source(entry['source']),
    restorePoint,
    window: boundedWindow(entry['window'], restorePoint),
    quota: boundedRows(
      entry['quota'],
      'quota',
      quotaRow,
      RESTORE_BASELINE_LIMITS.quotaCounters,
    ),
    sandbox: {
      reserved: inventory(
        sandbox['reserved'],
        'sandbox.reserved',
        sandboxRow,
        RESTORE_BASELINE_LIMITS.sandboxReservations,
      ),
      released: inventory(
        sandbox['released'],
        'sandbox.released',
        sandboxRow,
        RESTORE_BASELINE_LIMITS.sandboxReservations,
      ),
      allowance: allowanceRow(sandbox['allowance']),
    },
    idempotency: inventory(
      entry['idempotency'],
      'idempotency',
      idempotencyRow,
      RESTORE_BASELINE_LIMITS.idempotencyRecords,
    ),
    usage: boundedRows(
      entry['usage'],
      'usage',
      usageRow,
      RESTORE_BASELINE_LIMITS.usageGroups,
    ),
    billing: {
      closures: boundedRows(
        billing['closures'],
        'billing.closures',
        closureRow,
        RESTORE_BASELINE_LIMITS.billingRows,
      ),
      adjustments: boundedRows(
        billing['adjustments'],
        'billing.adjustments',
        adjustmentRow,
        RESTORE_BASELINE_LIMITS.billingRows,
      ),
    },
    requests: inventory(
      entry['requests'],
      'requests',
      requestRow,
      RESTORE_BASELINE_LIMITS.requestInventory,
    ),
    dispatchAttempts: inventory(
      entry['dispatchAttempts'],
      'dispatchAttempts',
      dispatchRow,
      RESTORE_BASELINE_LIMITS.dispatchInventory,
    ),
    ...(entry['operational'] === undefined
      ? {}
      : { operational: operationalEntry(entry['operational']) }),
    ...(entry['unavailable'] === undefined
      ? {}
      : {
          unavailable: rows(entry['unavailable'], 'unavailable', (item) =>
            text(item, 'unavailable'),
          ),
        }),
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
