import {
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  sandboxDispatchRefusal,
  sandboxOrganizationPolicy,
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
  it('caps reservations aggregated across Organizations created by one account', () => {
    expect(
      sandboxDispatchRefusal({
        organizationCount: 0,
        organizationLimit: 5,
        accountCount: 10,
        accountLimit: 10,
        environmentCount: 10,
      }),
    ).toBe('account_limit');
  });

  it('keeps customer and standing pools independent within the environment cap', () => {
    expect(
      sandboxDispatchRefusal({
        organizationCount: 0,
        organizationLimit: 5,
        environmentCount: 99,
        environmentLimit: 500,
        customerPoolCount: 400,
        customerPoolLimit: 400,
      }),
    ).toBe('customer_pool_limit');
    expect(
      sandboxDispatchRefusal({
        organizationCount: 0,
        organizationLimit: 5,
        environmentCount: 100,
        environmentLimit: 500,
        standingPoolCount: 100,
        standingPoolLimit: 100,
      }),
    ).toBe('standing_pool_limit');
  });
  it('requires creator attribution and snapshots standing entitlement', () => {
    expect(
      sandboxOrganizationPolicy({
        creatorId: 'usr_creator',
        entitlements: ['sandbox_standing'],
      }),
    ).toEqual({ creatorId: 'usr_creator', standing: true });
    expect(() =>
      sandboxOrganizationPolicy({ creatorId: null, entitlements: [] }),
    ).toThrow('Sandbox organization policy is unavailable');
  });
});
