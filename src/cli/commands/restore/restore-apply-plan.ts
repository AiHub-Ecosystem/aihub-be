import type {
  RestoreBaseline,
  RestoreBillingAdjustment,
  RestoreBillingClosure,
  RestoreSandboxReservation,
} from './restore-baseline';
import type { RestoreBaselineGuardDifference } from './restore-guard';
import {
  type RestoreIdempotencyComparison,
  type RestoreSandboxComparison,
  idempotencyStepLabel,
} from './restore-recovery';

/**
 * What `--apply` may do, ordered and retry-safe (#2440, ADR-0275). Each step
 * holds idempotent effects only: a quota counter is monotonic, a Sandbox
 * reservation or billing row is inserted with its original identity under an
 * insert-if-absent guard, and a pending idempotency row is failed only when it
 * is expired. Each retry plans from current store state and reapplies only a
 * safe effect that is still missing or lower.
 */
export type RestoreApplyStep =
  | {
      readonly kind: 'quota';
      readonly organizationId: string;
      readonly month: string;
      readonly count: number;
    }
  | {
      readonly kind: 'sandbox_reservation';
      readonly reservation: RestoreSandboxReservation;
    }
  | {
      readonly kind: 'idempotency_failed';
      readonly record: RestoreIdempotencyComparison['record'];
    }
  | {
      readonly kind: 'billing_closure';
      readonly closure: RestoreBillingClosure;
    }
  | {
      readonly kind: 'billing_adjustment';
      readonly adjustment: RestoreBillingAdjustment;
    };

export interface RestoreApplyPlanInput {
  readonly quota: readonly {
    readonly organizationId: string;
    readonly month: string;
    readonly baseline: number;
    readonly outcome: 'preserved' | 'missing' | 'lower';
  }[];
  readonly sandbox: readonly RestoreSandboxComparison[];
  readonly idempotency: readonly RestoreIdempotencyComparison[];
  readonly billingMissing: readonly RestoreBaselineGuardDifference[];
}

/**
 * Builds the ordered steps. Usage contributes none: the lost window stays
 * unknown and no usage row is invented, and request/dispatch rows are never
 * recreated because that would be fabricating evidence.
 */
export function planRestoreApply(
  baseline: RestoreBaseline,
  input: RestoreApplyPlanInput,
): readonly RestoreApplyStep[] {
  const steps: RestoreApplyStep[] = [];
  for (const row of input.quota) {
    if (row.outcome === 'preserved') continue;
    steps.push({
      kind: 'quota',
      organizationId: row.organizationId,
      month: row.month,
      count: row.baseline,
    });
  }

  const reservations = new Map(
    baseline.sandbox.reserved.rows.map((row) => [row.requestId, row]),
  );
  for (const difference of input.sandbox) {
    if (
      difference.kind === 'missing_reservation' &&
      difference.requestId !== undefined
    ) {
      const reservation = reservations.get(difference.requestId);
      if (reservation?.apiKeyId !== undefined) {
        steps.push({ kind: 'sandbox_reservation', reservation });
      }
    }
  }

  for (const row of input.idempotency) {
    if (row.outcome === 'expired_pending') {
      steps.push({ kind: 'idempotency_failed', record: row.record });
    }
  }

  for (const difference of input.billingMissing) {
    if (difference.kind === 'closure') {
      const closure = baseline.billing.closures.find(
        (row) =>
          row.organizationId === difference.organizationId &&
          row.month === difference.month &&
          row.operation === difference.operation,
      );
      if (closure !== undefined)
        steps.push({ kind: 'billing_closure', closure });
    } else {
      const adjustment = baseline.billing.adjustments.find(
        (row) => row.id === difference.id,
      );
      if (adjustment !== undefined) {
        steps.push({ kind: 'billing_adjustment', adjustment });
      }
    }
  }
  return steps;
}

/**
 * The one label for a step's idempotent effect, written to the baseline and
 * read back on retry. Both sites use this function so a partial run resumes.
 */
export function restoreStepLabel(step: RestoreApplyStep): string {
  switch (step.kind) {
    case 'quota':
      return `quota:${step.organizationId}:${step.month}`;
    case 'sandbox_reservation':
      return `sandbox:${step.reservation.requestId}`;
    case 'idempotency_failed':
      // The key hash is the only identity that separates two rows in one
      // scope. It stays an internal baseline label and is never emitted; the
      // label is built from the same canonical identity a re-run filters by.
      return idempotencyStepLabel(step.record);
    case 'billing_closure':
      return `closure:${step.closure.organizationId}:${step.closure.month}:${step.closure.operation}`;
    case 'billing_adjustment':
      return `adjustment:${step.adjustment.id}`;
  }
}
