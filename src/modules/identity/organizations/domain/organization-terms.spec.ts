import {
  type OrganizationTerms,
  organizationTermChanges,
} from './organization-terms';

const CURRENT: OrganizationTerms = {
  entitlements: ['writing', 'speaking'],
  rateLimitRpm: 60,
  maxConcurrent: 5,
  monthlyRequestQuota: 0,
  hardStopOnQuota: true,
};

describe('organizationTermChanges', () => {
  it('names only the requested terms that differ', () => {
    expect(
      organizationTermChanges(CURRENT, {
        rateLimitRpm: 60,
        monthlyRequestQuota: 1000,
        hardStopOnQuota: false,
      }),
    ).toEqual([
      { term: 'monthly_request_quota', from: 0, to: 1000 },
      { term: 'hard_stop_on_quota', from: true, to: false },
    ]);
  });

  it('tells no ceiling from a zero quota and from an unnamed one', () => {
    expect(
      organizationTermChanges(CURRENT, { monthlyRequestQuota: null }),
    ).toEqual([{ term: 'monthly_request_quota', from: 0, to: null }]);
    expect(organizationTermChanges(CURRENT, {})).toEqual([]);
    expect(
      organizationTermChanges(
        { ...CURRENT, monthlyRequestQuota: null },
        { monthlyRequestQuota: null },
      ),
    ).toEqual([]);
  });

  it('compares entitlements as a set', () => {
    expect(
      organizationTermChanges(CURRENT, {
        entitlements: ['speaking', 'writing', 'speaking'],
      }),
    ).toEqual([]);
    expect(
      organizationTermChanges(CURRENT, { entitlements: ['writing'] }),
    ).toEqual([
      { term: 'entitlements', from: ['writing', 'speaking'], to: ['writing'] },
    ]);
    // Same size, different member.
    expect(
      organizationTermChanges(CURRENT, {
        entitlements: ['writing', 'reading'],
      }),
    ).toHaveLength(1);
  });

  it('lists every term when all of them change', () => {
    expect(
      organizationTermChanges(CURRENT, {
        entitlements: ['writing'],
        rateLimitRpm: 600,
        maxConcurrent: 20,
        monthlyRequestQuota: null,
        hardStopOnQuota: false,
      }).map((change) => change.term),
    ).toEqual([
      'entitlements',
      'rate_limit_rpm',
      'max_concurrent',
      'monthly_request_quota',
      'hard_stop_on_quota',
    ]);
  });
});
