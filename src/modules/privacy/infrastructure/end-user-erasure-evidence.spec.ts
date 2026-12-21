import { outcomeMapping } from './end-user-erasure-evidence';

describe('end-user erasure outcome evidence', () => {
  it('does not add a batch for an outcome with no evidence', () => {
    const mapped = outcomeMapping({
      kind: 'unresolved',
      errorCode: 'database_unavailable',
    });

    expect(mapped).toEqual({
      status: 'unresolved',
      errorCode: 'database_unavailable',
      evidence: {},
    });
  });
});
