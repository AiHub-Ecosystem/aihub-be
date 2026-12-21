import { isRecord } from '@/common/is-record';
import type {
  RestoreBaseline,
  RestoreInventory,
  RestoreSandboxReservation,
} from './restore-baseline';
import {
  type RestoreIdempotencyComparison,
  type RestoreInventoryGap,
  type RestoreQuotaComparison,
  type RestoreSandboxComparison,
  type RestoreUsageGap,
  compareIdempotency,
  compareInventory,
  compareQuota,
  compareSandbox,
  compareUsage,
} from './restore-recovery';

/**
 * One bounded Sandbox inventory split by status: the sampled rows are what is
 * known exactly. A complete sample counts this status exactly; a truncated one
 * cannot split its unknown tail by status, so both keep the overall bound.
 */
export function sandboxInventory(
  sampled: readonly RestoreSandboxReservation[],
  status: RestoreSandboxReservation['status'],
  overallTotal: number,
): RestoreInventory<RestoreSandboxReservation> {
  const rows = sampled.filter((entry) => entry.status === status);
  const truncated = sampled.length < overallTotal;
  return {
    total: truncated ? overallTotal : rows.length,
    rows,
    truncated,
  };
}

/**
 * The observed state a check compares a baseline against, and the JSON lines
 * it prints. Aggregate counts alone cannot prove absence (ADR-0275), so every
 * line names the kind it reports and the rows it proved.
 */
export interface RestoreCurrentState {
  readonly quota: ReadonlyMap<string, number | null>;
  readonly sandbox: Parameters<typeof compareSandbox>[1];
  readonly idempotency: Parameters<typeof compareIdempotency>[1];
  readonly usage: Parameters<typeof compareUsage>[1];
  readonly requests: ReadonlySet<string>;
  readonly dispatchAttempts: ReadonlySet<string>;
}

export interface RestoreCheckSummary {
  readonly unknown: number;
  readonly preserved: number;
  readonly gaps: number;
}

function quotaLines(rows: readonly RestoreQuotaComparison[]): string[] {
  return rows.map((row) =>
    JSON.stringify({
      event: 'restore_evidence_quota',
      organization_id: row.organizationId,
      month: row.month,
      baseline: row.baseline,
      current: row.current,
      outcome: row.outcome,
      // A missing or lower counter is unresolved, so the gate must see it.
      ...(row.outcome === 'preserved' ? {} : { status: 'unknown' }),
    }),
  );
}

function sandboxLines(rows: readonly RestoreSandboxComparison[]): string[] {
  return rows.map((row) =>
    JSON.stringify({
      event: 'restore_evidence_sandbox',
      kind: row.kind,
      ...(row.requestId === undefined ? {} : { request_id: row.requestId }),
      ...(row.organizationId === undefined
        ? {}
        : { organization_id: row.organizationId }),
      ...(row.monthStart === undefined ? {} : { month_start: row.monthStart }),
      ...(row.baseline === undefined ? {} : { baseline: row.baseline }),
      ...(row.current === undefined ? {} : { current: row.current }),
      // Every difference is unresolved until reconciled, including a
      // reservation the restore lost: the gate must not clear on any of them.
      unknown: true,
    }),
  );
}

function idempotencyLines(
  rows: readonly RestoreIdempotencyComparison[],
): string[] {
  return (
    rows
      // A pending row that completed after the snapshot is the provider result
      // the baseline cannot recreate: reported as unknown, never rewritten.
      // A decisive row (completed or failed) now in another state is a state
      // conflict, also unknown. Only a pending row still pending is quiet.
      .filter(
        (row) =>
          row.outcome !== 'state_changed' ||
          row.record.state !== 'pending' ||
          row.currentState !== 'pending',
      )
      .map((row) =>
        JSON.stringify({
          event: 'restore_evidence_idempotency',
          operation: row.record.operation,
          organization_id: row.record.organizationId,
          // The full identity (ADR-0273): two rows in one Organization and
          // operation differ only by actor scope and key, so a label without
          // them would let one waiver clear both. The key hash is a hash,
          // never the raw key.
          actor_scope: row.record.actorScope,
          key_sha256: row.record.keySha256,
          baseline_state: row.record.state,
          current_state: row.currentState,
          outcome: row.outcome,
          at_most_once_held: false,
          ...(row.outcome === 'completed_after_snapshot'
            ? {
                provider_completion_after_snapshot: true,
                response_recreated: false,
              }
            : {}),
          ...(row.outcome === 'state_changed'
            ? { state_conflict: true, response_recreated: false }
            : {}),
          ...(row.outcome === 'expiry_changed'
            ? { expiry_conflict: true, response_recreated: false }
            : {}),
          ...(row.outcome === 'state_changed' ||
          row.outcome === 'expiry_changed' ||
          // A pending row past nothing is untouched but unresolved: it keeps
          // the gate open until an operator reconciles or waives it.
          row.outcome === 'unexpired_pending' ||
          row.outcome === 'completed_after_snapshot' ||
          row.outcome === 'missing'
            ? { status: 'unknown' }
            : {}),
        }),
      )
  );
}

function usageLines(rows: readonly RestoreUsageGap[]): string[] {
  return rows.map((row) =>
    JSON.stringify({
      event: 'restore_evidence_usage',
      organization_id: row.organizationId,
      operation: row.operation,
      month: row.month,
      baseline_success: row.baselineSuccess,
      current_success: row.currentSuccess,
      baseline_billable: row.baselineBillable,
      current_billable: row.currentBillable,
      status: 'unknown',
      policy:
        'no usage row is invented; a human billing:adjust compensates after review',
    }),
  );
}

function inventoryLines(
  gaps: readonly RestoreInventoryGap[],
  unknownCounts: {
    readonly requests: number;
    readonly dispatchAttempts: number;
  },
): string[] {
  const lines = gaps.map((gap) =>
    JSON.stringify({
      event: 'restore_evidence_inventory_gap',
      kind: gap.kind,
      id: gap.id,
      organization_id: gap.organizationId,
      operation: gap.operation,
      created_at: gap.createdAt,
      status: 'unknown',
    }),
  );
  for (const [kind, unknown] of [
    ['request', unknownCounts.requests],
    ['dispatch', unknownCounts.dispatchAttempts],
  ] as const) {
    if (unknown > 0) {
      lines.push(
        JSON.stringify({
          event: 'restore_evidence_inventory_truncated',
          kind,
          unknown_rows: unknown,
          status: 'unknown',
        }),
      );
    }
  }
  return lines;
}

/**
 * Compares one baseline with the current state and prints every gap. The
 * summary is not emitted here: a caller that appends more unknown lines
 * (truncated inventory, unavailable source, billing) adds them first and then
 * writes the one authoritative summary with `restoreCheckSummary`.
 */
export function checkRestoreEvidence(
  baseline: RestoreBaseline,
  current: RestoreCurrentState,
  now: Date,
): {
  readonly lines: readonly string[];
  readonly summary: RestoreCheckSummary;
} {
  const quota = compareQuota(baseline, current.quota);
  const sandbox = compareSandbox(baseline, current.sandbox);
  const idempotency = compareIdempotency(baseline, current.idempotency, now);
  const usage = compareUsage(baseline, current.usage);
  const inventory = compareInventory(baseline, current);

  const lines = [
    ...quotaLines(quota),
    ...sandboxLines(sandbox),
    ...idempotencyLines(idempotency),
    ...usageLines(usage),
    ...inventoryLines(inventory.gaps, inventory.unknownCounts),
  ];
  const unknown =
    quota.filter((row) => row.outcome !== 'preserved').length +
    sandbox.length +
    idempotency.filter(
      (row) =>
        row.outcome === 'state_changed' ||
        row.outcome === 'expiry_changed' ||
        row.outcome === 'completed_after_snapshot' ||
        row.outcome === 'missing',
    ).length +
    usage.length +
    inventory.gaps.length +
    inventory.unknownCounts.requests +
    inventory.unknownCounts.dispatchAttempts;
  const summary: RestoreCheckSummary = {
    unknown,
    preserved: quota.filter((row) => row.outcome === 'preserved').length,
    gaps: usage.length + inventory.gaps.length + sandbox.length,
  };
  return { lines, summary };
}

/** The one authoritative check summary of a complete report. */
export function restoreCheckSummary(
  baseline: RestoreBaseline,
  lines: readonly string[],
): string {
  const unknown = lines.filter(isUnknownLine).length;
  return JSON.stringify({
    event: 'restore_evidence_check_summary',
    restore_point: baseline.restorePoint,
    source: baseline.source.kind,
    unknown,
    status: unknown === 0 ? 'reconciled' : 'unknown',
  });
}

function isUnknownLine(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    if (!isRecord(value)) return false;
    return (
      value['event'] !== 'restore_evidence_check_summary' &&
      (value['status'] === 'unknown' || value['unknown'] === true)
    );
  } catch {
    return false;
  }
}
