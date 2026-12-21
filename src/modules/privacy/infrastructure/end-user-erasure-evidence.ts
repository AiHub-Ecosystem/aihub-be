import {
  COUNTER_KEYS,
  batchCounts,
} from '@/modules/privacy/application/end-user-erasure-step-executors';
import type { StepOutcome } from '@/modules/privacy/application/end-user-erasure.port';
import type { ErasureStepStatus } from '@/modules/privacy/domain/end-user-erasure-steps';

/**
 * How many recent batches one step keeps beside its summed totals. A step
 * retried for days would otherwise grow jsonb without bound and print one
 * ever-longer CLI line; the totals stay exact, and `batch_count` records how
 * many batches there were, so a capped list never reads as the whole history.
 */
export const RETAINED_BATCH_COUNT = 20;
const BATCH_COUNT_KEY = 'batch_count';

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

const BATCHES_KEY = 'batches';

/**
 * Per-batch counters sum; snapshot fields keep the latest value (D6). Each
 * batch is also kept under `batches` (bounded) with a running `batch_count`.
 */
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
    // see how the erasure advanced instead of only its final count. Only the
    // most recent batches are kept; batch_count keeps the real total.
    const batches = Array.isArray(merged[BATCHES_KEY])
      ? (merged[BATCHES_KEY] as unknown[])
      : [];
    const count =
      typeof merged[BATCH_COUNT_KEY] === 'number'
        ? merged[BATCH_COUNT_KEY]
        : batches.length;
    merged[BATCHES_KEY] = [...batches, batch].slice(-RETAINED_BATCH_COUNT);
    merged[BATCH_COUNT_KEY] = count + 1;
  }
  return merged;
}
