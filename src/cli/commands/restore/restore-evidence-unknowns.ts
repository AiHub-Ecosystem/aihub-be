import type { RestoreBaseline } from './restore-baseline';
import type { RestoreCurrentState } from './restore-evidence-report';
import { compareBillingAgainstBaseline } from './restore-guard';
import { idempotencyIdentity, idempotencyStepLabel } from './restore-recovery';

/**
 * The report lines a stored baseline still leaves unknown, and the baseline
 * a re-run compares against once its idempotent effects are settled. Pure
 * helpers, kept out of the store so each file stays focused (#2440).
 */

/**
 * The baseline after apply. An idempotency row is removed only while its
 * recorded failed state still exists; all other effects are checked against
 * current stores so a later loss remains visible and retryable.
 */
export function settledBaseline(
  baseline: RestoreBaseline,
  applied: ReadonlySet<string>,
  current: RestoreCurrentState['idempotency'],
): RestoreBaseline {
  return {
    ...baseline,
    idempotency: {
      ...baseline.idempotency,
      rows: baseline.idempotency.rows.filter((row) => {
        const currentRow = current.get(idempotencyIdentity(row));
        return !(
          applied.has(idempotencyStepLabel(row)) &&
          currentRow?.state === 'failed' &&
          currentRow.expiresAt.getTime() === Date.parse(row.expiresAt)
        );
      }),
    },
  };
}

/**
 * Evidence the source could not provide, printed as unknown: an empty section
 * would let the gate clear as if nothing had been lost there.
 */
export function unavailableLines(baseline: RestoreBaseline): string[] {
  return (baseline.unavailable ?? []).map((reason) =>
    JSON.stringify({
      event: 'restore_evidence_unavailable',
      kind: reason.split(':')[0] ?? reason,
      reason,
      status: 'unknown',
    }),
  );
}

/**
 * The rows a bounded inventory could not list: unknown, never absent, so no
 * reader treats the baseline as complete beyond its bound.
 */
export function boundedUnknownLines(baseline: RestoreBaseline): string[] {
  const lines: string[] = [];
  for (const [kind, inventory] of [
    ['sandbox_reserved', baseline.sandbox.reserved],
    ['sandbox_released', baseline.sandbox.released],
    ['idempotency', baseline.idempotency],
  ] as const) {
    // Only a truncated inventory has rows beyond its bound; a complete sample
    // is not unknown just because its total is smaller than another's.
    const unknown = inventory.truncated
      ? inventory.total - inventory.rows.length
      : 0;
    if (unknown > 0) {
      lines.push(
        JSON.stringify({
          event: 'restore_evidence_baseline_truncated',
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
 * Billing gaps as unknown lines: a closure or adjustment the baseline holds
 * and this database lost, or one it holds with other exact values, must reach
 * the gate, not only apply.
 */
export function billingUnknownLines(
  baseline: RestoreBaseline,
  identities: Parameters<typeof compareBillingAgainstBaseline>[1],
): string[] {
  return compareBillingAgainstBaseline(baseline, identities).missing.map(
    (row) =>
      JSON.stringify({
        event: 'restore_evidence_billing',
        kind: row.kind,
        organization_id: row.organizationId,
        month: row.month,
        ...(row.operation === undefined ? {} : { operation: row.operation }),
        ...(row.id === undefined ? {} : { id: row.id }),
        ...(row.reason === undefined ? {} : { reason: row.reason }),
        ...(row.field === undefined ? {} : { field: row.field }),
        ...(row.baselineTotal === undefined
          ? {}
          : {
              baseline_total: row.baselineTotal,
              current_total: row.currentTotal,
            }),
        status: 'unknown',
      }),
  );
}
