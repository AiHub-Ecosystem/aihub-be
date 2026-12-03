import { AppError } from '@/common/errors/app-error';
import {
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  sandboxDispatchRefusal,
  sandboxOrganizationPolicy,
  sandboxRequiresOrganizationPolicy,
  sandboxReservationAccepted,
  sandboxReservationPolicy,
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

  it.each([
    ['customer', 399, 100, undefined],
    ['standing', 400, 99, undefined],
    ['customer', 400, 0, 'customer_pool_limit'],
    ['standing', 0, 100, 'standing_pool_limit'],
  ] as const)(
    'applies only the %s pool limit',
    (pool, customer, standing, refusal) => {
      expect(
        sandboxDispatchRefusal({
          pool,
          organizationCount: 0,
          organizationLimit: 5,
          environmentCount: customer + standing,
          environmentLimit: 500,
          customerPoolCount: customer,
          standingPoolCount: standing,
          standingPoolLimit: 100,
        }),
      ).toBe(refusal);
    },
  );

  it.each([
    [false, undefined, true],
    [false, 'customer', true],
    [false, 'standing', false],
    [true, undefined, false],
  ] as const)(
    'requires Organization policy for trial=%s and pool=%s',
    (isTrial, pool, required) => {
      expect(sandboxRequiresOrganizationPolicy(isTrial, pool)).toBe(required);
    },
  );

  it.each([
    {
      isTrial: false,
      heldPool: undefined,
      standing: false,
      pool: 'customer',
      accountCreatorId: 'usr_creator',
    },
    {
      isTrial: false,
      heldPool: undefined,
      standing: true,
      pool: 'standing',
      accountCreatorId: undefined,
    },
    {
      isTrial: false,
      heldPool: 'customer',
      standing: true,
      pool: 'customer',
      accountCreatorId: 'usr_creator',
    },
    {
      isTrial: false,
      heldPool: 'standing',
      standing: false,
      pool: 'standing',
      accountCreatorId: undefined,
    },
    {
      isTrial: true,
      heldPool: undefined,
      standing: false,
      pool: 'customer',
      accountCreatorId: undefined,
    },
  ])(
    'resolves pool and account applicability for trial=$isTrial, held=$heldPool, standing=$standing',
    ({ isTrial, heldPool, standing, pool, accountCreatorId }) => {
      expect(
        sandboxReservationPolicy({
          isTrial,
          heldPool,
          organization: { creatorId: 'usr_creator', standing },
        }),
      ).toEqual({ pool, accountCreatorId });
    },
  );

  it('retains a standing snapshot without current Organization policy', () => {
    expect(
      sandboxReservationPolicy({
        isTrial: false,
        heldPool: 'standing',
        organization: undefined,
      }),
    ).toEqual({ pool: 'standing', accountCreatorId: undefined });
  });

  it('keeps trial reservations in the customer pool without creator policy', () => {
    expect(
      sandboxReservationPolicy({
        isTrial: true,
        heldPool: undefined,
        organization: undefined,
      }),
    ).toEqual({ pool: 'customer', accountCreatorId: undefined });
  });

  it('rejects an unknown persisted pool', () => {
    expect(() =>
      sandboxReservationPolicy({
        isTrial: false,
        heldPool: 'unknown',
        organization: { creatorId: 'usr_creator', standing: false },
      }),
    ).toThrow('Sandbox organization policy is unavailable');
  });

  it('requires creator attribution for a customer snapshot after a grant', () => {
    expect(() =>
      sandboxReservationPolicy({
        isTrial: false,
        heldPool: 'customer',
        organization: { creatorId: null, standing: true },
      }),
    ).toThrow('Sandbox organization policy is unavailable');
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
