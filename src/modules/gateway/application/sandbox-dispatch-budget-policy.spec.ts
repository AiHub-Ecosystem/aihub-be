import { AppError } from '@/common/errors/app-error';
import {
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  sandboxDispatchRefusal,
  sandboxOrganizationPolicy,
  sandboxReservationAccepted,
} from './sandbox-dispatch-budget-policy';

describe('Sandbox dispatch budget policy', () => {
  it.each(['policy_unavailable', 'organization_policy_unavailable'] as const)(
    'makes %s retryable',
    (outcome) => {
      let error: unknown;
      try {
        sandboxReservationAccepted(outcome);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ code: 'INTERNAL_ERROR', retryable: true });
    },
  );

  it('counts an existing trial unit once when it enters another approved month', () => {
    const counts = {
      organizationCount: 0,
      organizationLimit: 5,
      environmentCount: 0,
    };
    expect(
      sandboxDispatchRefusal({
        ...counts,
        trial: { keyCount: 2, monthlyCount: 0, alreadyReserved: true },
      }),
    ).toBeUndefined();
    expect(
      sandboxDispatchRefusal({
        ...counts,
        trial: { keyCount: 3, monthlyCount: 0, alreadyReserved: true },
      }),
    ).toBe('key_limit');
    expect(
      sandboxDispatchRefusal({
        ...counts,
        trial: { keyCount: 2, monthlyCount: 0 },
      }),
    ).toBe('key_limit');
  });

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

it('admits an explicitly granted operator Organization without creator attribution', () => {
  expect(
    sandboxOrganizationPolicy({
      creatorId: null,
      entitlements: ['sandbox_standing'],
    }),
  ).toEqual({ creatorId: null, standing: true });
});
