import { selfServeOrganizationTerms } from './create-organization';

describe('selfServeOrganizationTerms', () => {
  it('gives a self-serve Organization no Production quota and keeps Sandbox terms', () => {
    expect(selfServeOrganizationTerms()).toEqual({
      entitlements: ['writing', 'speaking'],
      rateLimitRpm: 60,
      maxConcurrent: 5,
      monthlyRequestQuota: 0,
      hardStopOnQuota: true,
    });
  });
});
