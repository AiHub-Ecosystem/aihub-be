import {
  gradedOperations,
  retryBudgetOperations,
} from '@/catalog/operations/operation-catalog';
import { GRADED_REQUEST_OPERATIONS } from './graded-request.decorator';

describe('graded request operations', () => {
  it('reads its membership from the catalog flag', () => {
    // One source: the decorator list is the catalog's `graded` flag, so the
    // two cannot drift.
    expect([...GRADED_REQUEST_OPERATIONS]).toEqual([...gradedOperations()]);
    expect([...retryBudgetOperations()].length).toBeGreaterThan(0);
  });
});
