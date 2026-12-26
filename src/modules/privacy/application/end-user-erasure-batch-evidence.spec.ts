import {
  RETAINED_BATCH_COUNT,
  mergeEvidence,
} from './end-user-erasure-batch-evidence';

describe('end-user erasure batch evidence', () => {
  it('keeps every batch beside the summed counters and the latest snapshot', () => {
    const first = mergeEvidence(undefined, {
      erased: 2,
      pending: 10,
      checked_at: 'first',
    });
    const second = mergeEvidence(first, {
      erased: 1,
      pending: 0,
      checked_at: 'second',
    });

    expect(second).toEqual({
      erased: 3,
      pending: 0,
      checked_at: 'second',
      batch_count: 2,
      batches: [
        { erased: 2, pending: 10 },
        { erased: 1, pending: 0 },
      ],
    });
  });

  it('bounds the retained batches but keeps the real batch count', () => {
    let evidence: Record<string, unknown> | undefined;
    for (let index = 0; index < RETAINED_BATCH_COUNT + 5; index += 1) {
      evidence = mergeEvidence(evidence, { erased: 1, pending: 1 });
    }

    const batches = evidence?.['batches'];
    expect(batches).toHaveLength(RETAINED_BATCH_COUNT);
    // A capped list must not read as the whole history.
    expect(evidence?.['batch_count']).toBe(RETAINED_BATCH_COUNT + 5);
    expect(evidence?.['erased']).toBe(RETAINED_BATCH_COUNT + 5);
  });

  it('merges into legacy evidence that has no batches', () => {
    // Older evidence summed counters but kept no batch list. The totals keep
    // summing; batch_count starts at the batches recorded from now on, so it
    // does not pretend to know the batches behind the legacy total.
    expect(
      mergeEvidence(
        { erased: 5, pending: 0, checked_at: 'old' },
        { erased: 2, pending: 3 },
      ),
    ).toEqual({
      erased: 7,
      pending: 3,
      checked_at: 'old',
      batches: [{ erased: 2, pending: 3 }],
      batch_count: 1,
    });
  });

  it('keeps a drain wait as a snapshot instead of a batch', () => {
    // Drain reports only pending/checked_at and deletes nothing: counting it
    // as a batch would push real erasure history out of the bounded list.
    const waiting = mergeEvidence(undefined, {
      pending: 3,
      checked_at: 'first',
    });
    const caughtUp = mergeEvidence(waiting, { pending: 0 });

    expect(caughtUp).toEqual({ pending: 0, checked_at: 'first' });
  });

  it('keeps a zero-progress pass as a snapshot and records a later productive one', () => {
    // A chart pass whose store refused every delete reports { erased: 0,
    // pending: 1 }. Counting it would fill the 20-batch history with empty
    // passes and push out real erasure history.
    const refused = mergeEvidence(undefined, { erased: 0, pending: 1 });
    expect(refused).toEqual({ erased: 0, pending: 1 });

    const productive = mergeEvidence(refused, { erased: 2, pending: 1 });
    expect(productive).toEqual({
      erased: 2,
      pending: 1,
      batch_count: 1,
      batches: [{ erased: 2, pending: 1 }],
    });
  });

  it('drops a reason once a later pass reports pending without one', () => {
    const refused = mergeEvidence(undefined, {
      erased: 0,
      pending: 1,
      reason_code: 'chart_store_unavailable',
    });

    // The store answered again: a completed step must not still blame it.
    expect(mergeEvidence(refused, { erased: 1, pending: 0 })).toEqual({
      erased: 1,
      pending: 0,
      batch_count: 1,
      batches: [{ erased: 1, pending: 0 }],
    });
    // An outcome that reports no pass says nothing about the reason.
    expect(mergeEvidence(refused, {})).toEqual(refused);
  });
});
