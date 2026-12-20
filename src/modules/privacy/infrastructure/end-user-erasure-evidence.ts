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
/** What one recorded batch keeps: its counters and the remainder it saw. */
const BATCH_KEYS = new Set([...COUNTER_KEYS, 'pending']);
const BATCHES_KEY = 'batches';

function batchCounts(
  evidence: Record<string, unknown>,
): Record<string, number> | undefined {
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(evidence)) {
    if (BATCH_KEYS.has(key) && typeof value === 'number') counts[key] = value;
  }
  return Object.keys(counts).length === 0 ? undefined : counts;
}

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
  const batch = batchCounts(next);
  for (const [key, value] of Object.entries(next)) {
    if (key === BATCHES_KEY) continue;
    const prior = merged[key];
    merged[key] =
      COUNTER_KEYS.has(key) &&
      typeof value === 'number' &&
      typeof prior === 'number'
        ? prior + value
        : value;
  }
  if (batch !== undefined) {
    // Each batch stays durable beside the summed total, so an operator can
    // see how the erasure advanced instead of only its final count.
    const batches = Array.isArray(merged[BATCHES_KEY])
      ? (merged[BATCHES_KEY] as unknown[])
      : [];
    merged[BATCHES_KEY] = [...batches, batch];
  }
  return merged;
}
