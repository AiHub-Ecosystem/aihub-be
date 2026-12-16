import type { StepOutcome } from '@/modules/privacy/application/end-user-erasure.port';
import type { ErasureStepStatus } from '@/modules/privacy/domain/end-user-erasure-steps';

interface OutcomeMapping {
  readonly status: ErasureStepStatus;
  readonly errorCode: string | null;
  readonly evidence: Record<string, unknown>;
}

/** The one place each outcome kind becomes a stored step result. */
export function outcomeMapping(outcome: StepOutcome): OutcomeMapping {
  switch (outcome.kind) {
    case 'completed':
      return {
        status: 'completed',
        errorCode: null,
        evidence: outcome.evidence,
      };
    case 'progress':
      return {
        status: 'pending',
        errorCode: null,
        evidence: outcome.evidence,
      };
    case 'unresolved':
      return {
        status: 'unresolved',
        errorCode: outcome.errorCode,
        evidence: {},
      };
    case 'action_required':
      return {
        status: 'action_required',
        errorCode: outcome.errorCode,
        evidence: {},
      };
    case 'held':
      return { status: 'held', errorCode: null, evidence: {} };
  }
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
