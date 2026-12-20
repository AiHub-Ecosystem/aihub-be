import { mergeEvidence, outcomeMapping } from './end-user-erasure-evidence';

describe('end-user erasure evidence', () => {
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
      batches: [
        { erased: 2, pending: 10 },
        { erased: 1, pending: 0 },
      ],
    });
  });

  it('does not add a batch for an outcome with no evidence', () => {
    const mapped = outcomeMapping({
      kind: 'unresolved',
      errorCode: 'database_unavailable',
    });

    expect(mergeEvidence(undefined, mapped.evidence)).toEqual({});
  });
});
