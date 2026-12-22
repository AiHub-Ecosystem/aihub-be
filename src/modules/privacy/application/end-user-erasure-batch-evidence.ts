/** Counters a batch reports; see `batchCounts` for what a batch keeps. */
const COUNTER_KEYS: ReadonlySet<string> = new Set([
  'erased',
  'deleted',
  'anonymized',
]);
const BATCH_KEYS = new Set([...COUNTER_KEYS, 'pending']);

/**
 * What one recorded batch keeps: its counts (erased, deleted, anonymized,
 * pending), never a code, timestamp or identifier. The sweep's per-batch
 * report and the durable step evidence share this one definition. A pass is a
 * batch only when a counter is above zero: a drain wait, or a pass that
 * erased nothing because a store refused or an upload URL was live, keeps its
 * latest snapshot instead of filling the bounded history with empty passes.
 */
export function batchCounts(
  evidence: Record<string, unknown>,
): Record<string, number> | undefined {
  const counts: Record<string, number> = {};
  let erasedAnyRow = false;
  for (const [key, value] of Object.entries(evidence)) {
    if (BATCH_KEYS.has(key) && typeof value === 'number') {
      counts[key] = value;
      if (COUNTER_KEYS.has(key) && value > 0) erasedAnyRow = true;
    }
  }
  return erasedAnyRow ? counts : undefined;
}

/**
 * How many recent batches one step keeps beside its summed totals. A step
 * retried for days would otherwise grow jsonb without bound and print one
 * ever-longer CLI line; the totals stay exact, and `batch_count` records how
 * many batches there were, so a capped list never reads as the whole history.
 */
export const RETAINED_BATCH_COUNT = 20;
const BATCH_COUNT_KEY = 'batch_count';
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
  // `reason_code` explains the `pending` reported beside it, so a pass that
  // reports a new `pending` without one retires the earlier reason.
  if ('pending' in next) delete merged['reason_code'];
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
