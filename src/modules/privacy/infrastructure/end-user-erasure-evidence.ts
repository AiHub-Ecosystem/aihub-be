import { internalError } from '@/common/errors/app-error';
import type { StepOutcome } from '@/modules/privacy/application/end-user-erasure.port';
import type { ErasureStepStatus } from '@/modules/privacy/domain/end-user-erasure-steps';

export function outcomeErrorCode(outcome: StepOutcome): string | null {
  return outcome.kind === 'unresolved' || outcome.kind === 'action_required'
    ? outcome.errorCode
    : null;
}

export function outcomeEvidence(outcome: StepOutcome): Record<string, unknown> {
  return outcome.kind === 'completed' || outcome.kind === 'progress'
    ? outcome.evidence
    : {};
}

/** Per-batch counters sum; snapshot fields keep the latest value (D6). */
const COUNTER_KEYS = new Set(['erased', 'deleted', 'anonymized']);

export function mergeEvidence(
  previous: unknown,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> =
    typeof previous === 'object' &&
    previous !== null &&
    !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(next)) {
    const prior = merged[key];
    merged[key] =
      COUNTER_KEYS.has(key) &&
      typeof value === 'number' &&
      typeof prior === 'number'
        ? prior + value
        : value;
  }
  return merged;
}

export function outcomeStatus(outcome: StepOutcome): ErasureStepStatus {
  switch (outcome.kind) {
    case 'completed':
      return 'completed';
    case 'progress':
      return 'pending';
    case 'unresolved':
      return 'unresolved';
    case 'action_required':
      return 'action_required';
    case 'held':
      return 'held';
    default: {
      const never: never = outcome;
      throw internalError(`Unknown erasure outcome ${String(never)}`);
    }
  }
}
