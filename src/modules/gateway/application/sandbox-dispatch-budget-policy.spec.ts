import {
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  sandboxDispatchRefusal,
} from './sandbox-dispatch-budget-policy';

describe('Sandbox dispatch budget policy', () => {
  it('admits only while both locked reservation counts are below their limits', () => {
    expect(
      sandboxDispatchRefusal({
        organizationCount: 4,
        organizationLimit: 5,
        environmentCount: SANDBOX_ENVIRONMENT_MONTHLY_LIMIT - 1,
      }),
    ).toBeUndefined();
    expect(
      sandboxDispatchRefusal({
        organizationCount: 5,
        organizationLimit: 5,
        environmentCount: 0,
      }),
    ).toBe('organization_limit');
    expect(
      sandboxDispatchRefusal({
        organizationCount: 0,
        organizationLimit: 5,
        environmentCount: SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
      }),
    ).toBe('shared_limit');
  });

  it('does not admit reservations against a zero Organization allowance', () => {
    expect(
      sandboxDispatchRefusal({
        organizationCount: 0,
        organizationLimit: 0,
        environmentCount: 0,
      }),
    ).toBe('organization_limit');
  });
});
