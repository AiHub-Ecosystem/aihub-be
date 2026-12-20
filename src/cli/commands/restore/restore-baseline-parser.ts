import {
  RESTORE_BASELINE_SCHEMA_VERSION,
  type RestoreBaseline,
  RestoreBaselineError,
  type RestoreBaselineSource,
  type RestoreBaselineWindow,
} from './restore-baseline';
import {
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
      reserved: inventory(sandbox['reserved'], 'sandbox.reserved', sandboxRow),
      released: inventory(sandbox['released'], 'sandbox.released', sandboxRow),
      allowance: allowanceRow(sandbox['allowance']),
    },
    idempotency: inventory(entry['idempotency'], 'idempotency', idempotencyRow),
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
