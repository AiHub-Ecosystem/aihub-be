import { isRetryBudgetRefusal } from './n-minus-one-api-key-cache-probe';

describe('N-1 retry-budget refusal classification', () => {
  it('accepts only the retry-budget 429 envelope', () => {
    expect(
      isRetryBudgetRefusal({
        status: 429,
        body: {
          error: {
            code: 'RATE_LIMITED',
            message: 'Organization retry budget exceeded',
          },
        },
      }),
    ).toBe(true);
    expect(
      isRetryBudgetRefusal({
        status: 429,
        body: {
          error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded' },
        },
      }),
    ).toBe(false);
    expect(
      isRetryBudgetRefusal({
        status: 429,
        body: { error: { code: 'QUOTA_EXCEEDED', message: 'Quota exceeded' } },
      }),
    ).toBe(false);
    expect(isRetryBudgetRefusal({ status: 200, body: undefined })).toBe(false);
  });
});
