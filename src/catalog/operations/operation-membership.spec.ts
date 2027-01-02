import {
  OPERATION_CATALOG,
  completedReplayOperations,
  gradedOperations,
  retryBudgetOperations,
} from '@/catalog/operations/operation-catalog';

describe('catalog membership flags', () => {
  it('puts every retry-budgeted operation on the graded chain', () => {
    const graded = new Set<string>(gradedOperations());
    expect(
      retryBudgetOperations().filter((operation) => !graded.has(operation)),
    ).toEqual([]);
  });

  it('puts every completed-replay operation under the retry budget', () => {
    const retry = new Set<string>(retryBudgetOperations());
    expect(
      completedReplayOperations().filter((operation) => !retry.has(operation)),
    ).toEqual([]);
  });

  it('keeps the keyless Speaking question grading under the retry budget', () => {
    // The flag is not derived from `idempotency`: this operation takes no
    // Idempotency-Key but is admitted with the grading-jobs create key.
    expect(retryBudgetOperations()).toContain('speaking.v2.question-grading');
    expect(
      retryBudgetOperations().filter(
        (operation) => OPERATION_CATALOG[operation].idempotency === 'none',
      ),
    ).toEqual(['speaking.v2.question-grading']);
  });

  it('keeps GET operations out of the retry budget and replay bypass', () => {
    // GET reads run the graded chain without an Idempotency-Key, so they never
    // join the keyed budgets (even when model-metered, per ADR-0293).
    const isGet = (operation: string): boolean =>
      OPERATION_CATALOG[operation as keyof typeof OPERATION_CATALOG].method ===
      'GET';
    expect(retryBudgetOperations().filter(isGet)).toEqual([]);
    expect(completedReplayOperations().filter(isGet)).toEqual([]);
  });
});
