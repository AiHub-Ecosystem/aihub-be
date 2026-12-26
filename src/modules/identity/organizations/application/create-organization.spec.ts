import { createRequestContext } from '@/common/request-context/request-context.factory';
import {
  CreateOrganization,
  selfServeOrganizationTerms,
} from './create-organization';
import type { OrganizationCreationRecordPort } from './organization-creation-record.port';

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

describe('CreateOrganization legal acceptance', () => {
  const record: jest.Mocked<OrganizationCreationRecordPort> = {
    createOrganization: jest.fn(),
  };
  const create = new CreateOrganization(record, selfServeOrganizationTerms(), {
    termsOfService: 'terms-1',
    privacyPolicy: 'privacy-1',
  });
  const input = {
    context: createRequestContext({
      requestId: 'req_test',
      receivedAt: new Date(),
      deadlineMs: 1_000,
      userId: 'usr_test',
      scopes: [],
    }),
    userId: 'usr_test',
    name: 'Example Organization',
  } as const;

  beforeEach(() => record.createOrganization.mockReset());

  it('forwards a matching terms version for organization-scoped persistence', async () => {
    record.createOrganization.mockResolvedValue({
      kind: 'created',
      organizationId: 'org_test',
    });
    await expect(
      create.create({ ...input, termsOfServiceVersion: 'terms-1' }),
    ).resolves.toMatchObject({ organizationId: 'org_test' });
    expect(
      record.createOrganization.mock.calls[0]?.[0].termsOfServiceVersion,
    ).toBe('terms-1');
  });

  it('rejects a mismatched version before calling the record port', async () => {
    await expect(
      create.create({ ...input, termsOfServiceVersion: 'stale' }),
    ).rejects.toMatchObject({ code: 'LEGAL_ACCEPTANCE_REQUIRED' });
    expect(record.createOrganization.mock.calls).toHaveLength(0);
  });
});
