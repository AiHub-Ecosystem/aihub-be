import { RETAINED_BATCH_COUNT } from '@/modules/privacy/application/end-user-erasure-step-executors';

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

  it('bounds the retained batches while the summed counters stay exact', () => {
    let evidence: Record<string, unknown> | undefined;
    for (let index = 0; index < RETAINED_BATCH_COUNT + 5; index += 1) {
      evidence = mergeEvidence(evidence, { erased: 1, pending: 1 });
    }

    const batches = evidence?.['batches'];
    expect(batches).toHaveLength(RETAINED_BATCH_COUNT);
    expect(evidence?.['erased']).toBe(RETAINED_BATCH_COUNT + 5);
  });
});
