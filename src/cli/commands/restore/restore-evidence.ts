import { internalError } from '@/common/errors/app-error';
import {
  RESTORE_BASELINE_SCHEMA_VERSION,
  type RestoreBaseline,
  type RestoreBaselineSource,
  parseRestoreBaselineText,
  windowFromRestorePoint,
} from './restore-baseline';
import { withRestoreEvidenceStore } from './restore-evidence-runtime';
import type {
  RestoreEvidenceCliInput,
  RestoreEvidenceStore,
} from './restore-evidence-store';
import {
  readSafeBaselineFile,
  requireHeldFence,
  writeAtomicBaseline,
} from './restore-fence';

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
  redisDatabase: number | undefined,
): RestoreBaselineSource {
  const kind = input.sourceKind ?? 'live';
  if (kind === 'dump' && (input.dump?.trim() ?? '') === '') {
    throw internalError('--dump names the dump a dump-sourced baseline read');
  }
  return {
    kind,
    ...(kind === 'dump' ? { dump: input.dump?.trim() ?? '' } : {}),
    database,
    ...(kind === 'live' && redisDatabase !== undefined
      ? { redisDatabase }
      : {}),
    capturedAt: capturedAt.toISOString(),
    capturedBy: requireActor(input.actor),
  };
}

export async function runRestoreEvidenceCommand(
  input: RestoreEvidenceCliInput,
): Promise<RestoreBaseline> {
  const emit = input.emit ?? console.log;
  const now = input.now ?? (() => new Date());
  const actor = requireActor(input.actor);
  requireUrl(input.databaseUrl, 'DATABASE_URL');
  requireUrl(input.redisUrl, 'REDIS_URL');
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
    const capturedAt = now();
    const database = await store.databaseName();
    const evidence = await store.readEvidence(
      windowFromRestorePoint(point, capturedAt.toISOString()),
    );
    const baseline: RestoreBaseline = {
      schemaVersion: RESTORE_BASELINE_SCHEMA_VERSION,
      source: source(input, capturedAt, database, store.redisDatabase),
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
  if (
    input.mode === 'apply' &&
    baseline.source.kind === 'dump' &&
    input.acknowledgeDumpSource !== true
  ) {
    throw internalError(
      '--apply requires live-source evidence unless --acknowledge-dump-source true names a reason and admission policy',
    );
  }
  if (input.mode === 'apply' && baseline.source.kind === 'dump') {
    if (
      (input.dumpSourceReason?.trim() ?? '') === '' ||
      (input.admissionPolicy?.trim() ?? '') === ''
    ) {
      throw internalError(
        'a dump-sourced apply requires --dump-source-reason and --admission-policy',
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
    const report = await store.check(baseline, now());
    for (const line of report.lines) emit(line);
    return baseline;
  }

  const report = await store.apply(baseline, now(), actor);
  for (const line of report.lines) emit(line);
  return baseline;
}
