import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  RESTORE_BASELINE_SCHEMA_VERSION,
  type RestoreBaseline,
  type RestoreBaselineSource,
  overBoundEvidence,
  restoreDatabaseEndpointHost,
  sameRestoreSourceIdentity,
} from './restore-baseline';
import {
  parseRestoreBaselineText,
  windowFromRestorePoint,
} from './restore-baseline-parser';
import { withRestoreEvidenceStore } from './restore-evidence-runtime';
import {
  type RestoreEvidenceCliInput,
  RestoreEvidenceGateError,
  type RestoreEvidenceStore,
} from './restore-evidence-store';
import {
  readSafeBaselineFile,
  requireHeldFence,
  writeAtomicBaseline,
} from './restore-fence';
import {
  type RestoreWaiver,
  evaluateRestoreGate,
  operationalEvidence,
} from './restore-gate';

/**
 * `restore:evidence` (#2440, ADR-0265, ADR-0275): one command with three
 * modes. `--capture` writes the baseline while the fence holds and the stores
 * are still readable; `--check` (the default) only compares and prints gaps;
 * `--apply` performs the conservative recovery writes. Nothing else writes.
 */
export type { RestoreEvidenceCliInput };

function requireActor(actor: string | undefined): string {
  const trimmed = actor?.trim() ?? '';
  if (trimmed.length === 0) {
    throw internalError('--actor is required for restore:evidence');
  }
  return trimmed;
}

function requireUrl(value: string, name: string): string {
  if (value.trim().length === 0) {
    throw internalError(`${name} is required`);
  }
  return value;
}

function restorePoint(value: string | undefined): string {
  const parsed = value === undefined ? Number.NaN : Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw internalError('--restore-point must be an ISO-8601 timestamp');
  }
  return new Date(parsed).toISOString();
}

function source(
  input: RestoreEvidenceCliInput,
  capturedAt: Date,
  database: string,
  databaseHost: string,
  redisDatabase: number | undefined,
  redisHost: string | undefined,
): RestoreBaselineSource {
  const kind = input.sourceKind ?? 'live';
  if (kind === 'dump' && (input.dump?.trim() ?? '') === '') {
    throw internalError('--dump names the dump a dump-sourced baseline read');
  }
  return {
    kind,
    ...(kind === 'dump' ? { dump: input.dump?.trim() ?? '' } : {}),
    database,
    databaseHost,
    ...(kind === 'live' && redisDatabase !== undefined
      ? { redisDatabase }
      : {}),
    ...(kind === 'live' && redisHost !== undefined ? { redisHost } : {}),
    capturedAt: capturedAt.toISOString(),
    capturedBy: requireActor(input.actor),
  };
}

/** The host part of a Redis URL, without credentials or the database index. */
function redisHostOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.host === '' ? undefined : parsed.host;
  } catch {
    return undefined;
  }
}

export async function runRestoreEvidenceCommand(
  input: RestoreEvidenceCliInput,
): Promise<RestoreBaseline> {
  const emit = input.emit ?? console.log;
  const now = input.now ?? (() => new Date());
  const actor = requireActor(input.actor);
  requireUrl(input.databaseUrl, 'DATABASE_URL');
  // A dump baseline (capture, check or apply) reads a restored copy and must
  // not reach live Redis; every live mode needs it.
  if (input.sourceKind !== 'dump') {
    requireUrl(input.redisUrl, 'REDIS_URL');
  }
  if (input.store !== undefined) {
    return runWithStore(input, input.store, emit, now, actor);
  }
  return withRestoreEvidenceStore(input, async (store) =>
    runWithStore(input, store, emit, now, actor),
  );
}

async function runWithStore(
  input: RestoreEvidenceCliInput,
  store: RestoreEvidenceStore,
  emit: (line: string) => void,
  now: () => Date,
  actor: string,
): Promise<RestoreBaseline> {
  if (input.mode === 'capture') {
    const point = restorePoint(input.restorePoint);
    // ADR-0275: capture also runs under the held fence with the marker's
    // Restore point, so traffic or a restore cannot change the snapshot.
    requireHeldFence(input.env ?? process.env, point);
    const capturedAt = now();
    const database = await store.databaseName();
    const databaseHost = restoreDatabaseEndpointHost(input.databaseUrl);
    if (databaseHost === undefined) {
      throw internalError(
        'DATABASE_URL needs a configured host to identify restore evidence',
      );
    }
    // A dump-sourced baseline is only honest when it read the scratch restore
    // of that dump, named explicitly, and not the live target.
    if (input.sourceKind === 'dump') {
      const scratch = input.scratchDatabase?.trim() ?? '';
      if (scratch === '') {
        throw internalError(
          '--source dump requires --scratch-database naming the restored scratch database',
        );
      }
      // The connection must reach the named scratch restore and nothing else:
      // a live database is never called a dump source.
      if (database !== scratch) {
        throw internalError(
          'DATABASE_URL does not point at --scratch-database; restore the dump there and point the container at it',
        );
      }
      if (!/restore|scratch/i.test(database)) {
        throw internalError(
          '--scratch-database must be a restore or scratch database, not a live one',
        );
      }
    }
    const evidence = await store.readEvidence(
      windowFromRestorePoint(point, capturedAt.toISOString()),
    );
    // Never write a baseline the parser would reject: an over-bound section
    // fails capture here, with the section named, instead of producing a file
    // that check and apply cannot read.
    const overBound = overBoundEvidence(evidence);
    if (overBound !== undefined) {
      throw internalError(
        `restore evidence exceeds its baseline bound: ${overBound}; reconcile or reduce the window before capturing`,
      );
    }
    const baseline: RestoreBaseline = {
      schemaVersion: RESTORE_BASELINE_SCHEMA_VERSION,
      source: source(
        input,
        capturedAt,
        database,
        databaseHost,
        store.redisDatabase,
        redisHostOf(input.redisUrl),
      ),
      restorePoint: point,
      window: windowFromRestorePoint(point, capturedAt.toISOString()),
      ...evidence,
    };
    const out = input.out?.trim() ?? '';
    if (out === '') {
      throw internalError('--out is required for restore:evidence --capture');
    }
    const path = writeAtomicBaseline({
      path: out,
      content: `${JSON.stringify(baseline, null, 2)}\n`,
    });
    emit(
      JSON.stringify({
        event: 'restore_evidence_captured',
        path,
        mode: '0600',
        schema_version: baseline.schemaVersion,
        source: baseline.source.kind,
        restore_point: baseline.restorePoint,
        window_from: baseline.window.from,
        window_to: baseline.window.to,
        actor,
      }),
    );
    return baseline;
  }

  const path =
    (input.mode === 'apply' ? input.out : input.baseline)?.trim() ?? '';
  if (path === '') {
    throw internalError(
      input.mode === 'apply'
        ? '--out is required for restore:evidence --apply'
        : '--baseline is required for restore:evidence --check',
    );
  }
  const baseline = parseRestoreBaselineText(readSafeBaselineFile(path));
  requireHeldFence(input.env ?? process.env, baseline.restorePoint);
  // The baseline must describe the stores now bound: a live baseline from
  // another database or Redis database would compare the wrong tier's state.
  const database = await store.databaseName();
  if (baseline.source.kind === 'live') {
    const databaseHost = restoreDatabaseEndpointHost(input.databaseUrl);
    const redisHost = redisHostOf(input.redisUrl);
    if (
      databaseHost === undefined ||
      !sameRestoreSourceIdentity(baseline.source, {
        database,
        databaseHost,
        redisDatabase: store.redisDatabase,
        redisHost,
      })
    ) {
      throw internalError(
        'the baseline was captured from another database, Redis database or host; capture it from this deployment',
      );
    }
  } else {
    // A dump baseline is the one accepted exception: its scratch database
    // legitimately differs, so the operator must declare the dump source and
    // (for apply) acknowledge the weaker evidence explicitly.
    if (input.sourceKind !== 'dump') {
      throw internalError(
        'a dump-sourced baseline requires --source dump so no live Redis is read',
      );
    }
  }
  // A dump baseline is inspectable with --check; only apply needs the
  // operator's explicit acknowledgement of the weaker source.
  if (input.mode === 'apply' && baseline.source.kind === 'dump') {
    if (input.acknowledgeDumpSource !== true) {
      throw internalError(
        'a dump-sourced baseline needs --acknowledge-dump-source true with --dump-source-reason and --admission-policy',
      );
    }
    if (
      (input.dumpSourceReason?.trim() ?? '') === '' ||
      (input.admissionPolicy?.trim() ?? '') === ''
    ) {
      throw internalError(
        'a dump-sourced baseline requires --dump-source-reason and --admission-policy',
      );
    }
    emit(
      JSON.stringify({
        event: 'restore_evidence_weaker_source',
        source: 'dump',
        dump: baseline.source.dump,
        reason: input.dumpSourceReason?.trim(),
        admission_policy: input.admissionPolicy?.trim(),
        actor,
      }),
    );
  }

  if (input.mode === 'check') {
    const checkedAt = now();
    const report = await store.check(baseline, checkedAt);
    for (const line of report.lines) emit(line);
    emitGate(baseline, report.lines, emit);
    return baseline;
  }

  const appliedAt = now();
  const waivers = requestedWaivers(input, actor, appliedAt);
  const report = await store.apply(baseline, appliedAt, actor, { waivers });
  for (const line of report.lines) emit(line);
  // A waiver clears only its matching unresolved item, and a stopped apply is
  // never cleared: the post-apply evidence is re-derived by the store.
  const gate = emitGate(baseline, report.lines, emit, waivers);
  // Record what this run settled, so a retry resumes instead of repeating.
  writeAtomicBaseline({
    path,
    content: `${JSON.stringify(
      {
        ...baseline,
        operational: operationalEvidence(baseline, {
          appliedSteps: report.appliedSteps ?? [],
          waivers,
        }),
      },
      null,
      2,
    )}\n`,
  });
  if (!gate.cleared || report.stopped !== undefined) {
    throw new RestoreEvidenceGateError(gate.open);
  }
  return baseline;
}

/**
 * Evaluates the gate over the unknowns a report printed and emits one line.
 * A waiver clears its own label; the returned summary is what apply checks
 * before it may claim the gate is cleared.
 */
function emitGate(
  baseline: RestoreBaseline,
  lines: readonly string[],
  emit: (line: string) => void,
  waivers: readonly RestoreWaiver[] = [],
): ReturnType<typeof evaluateRestoreGate> {
  const gate = evaluateRestoreGate(
    baseline,
    lines
      .map((line) => unknownLabel(line))
      .filter((label): label is string => label !== undefined),
    waivers,
  );
  emit(
    JSON.stringify({
      event: 'restore_evidence_gate',
      unresolved: gate.unresolved.length,
      waived: gate.waived.length,
      open: gate.open,
      cleared: gate.cleared,
    }),
  );
  return gate;
}

/**
 * `--waiver <labels> --waiver-reason <text> --admission-policy <text>`: the
 * operator's explicit decision for each unknown, recorded in the baseline.
 */
function requestedWaivers(
  input: RestoreEvidenceCliInput,
  actor: string,
  at: Date,
): readonly RestoreWaiver[] {
  const labels = (input.waiver ?? '')
    .split(',')
    .filter((label) => label !== '');
  if (labels.length === 0) return [];
  const reason = input.waiverReason?.trim() ?? '';
  const admissionPolicy = input.admissionPolicy?.trim() ?? '';
  if (reason === '' || admissionPolicy === '') {
    throw internalError(
      '--waiver requires --waiver-reason and --admission-policy',
    );
  }
  const waivedAt = at.toISOString();
  return labels.map((unknown) => ({
    unknown,
    actor,
    reason,
    admissionPolicy,
    at: waivedAt,
  }));
}

/** The unknown label a report line carries, for the gate. */
function unknownLabel(line: string): string | undefined {
  const record = jsonRecord(line);
  if (
    record === undefined ||
    // The summary aggregates the individual unknowns below it: it is not an
    // item to reconcile or waive, and its label would never clear.
    record['event'] === 'restore_evidence_check_summary' ||
    (record['status'] !== 'unknown' && record['unknown'] !== true)
  ) {
    return undefined;
  }
  return label(record, record['kind'] ?? record['event'] ?? record['outcome']);
}

/**
 * The canonical label: the kind plus every identity dimension the line
 * carries, in one fixed order. A waiver names exactly one unknown, so a label
 * missing month, operation or adjustment identity would clear several.
 */
function label(
  record: Record<string, unknown>,
  kind: unknown,
): string | undefined {
  if (typeof kind !== 'string') return undefined;
  const parts = [
    record['organization_id'],
    record['month'],
    record['month_start'],
    record['operation'],
    record['actor_scope'],
    record['key_sha256'],
    record['request_id'],
    record['id'],
  ]
    // A present field keeps its position even when empty (an idempotency row's
    // actor scope may be ''), and each part is encoded so a ':' inside one can
    // never shift the next: the label is one canonical identity.
    .filter((part): part is string => typeof part === 'string')
    .map((part) => encodeURIComponent(part));
  return [kind, ...parts].join(':');
}

function jsonRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
