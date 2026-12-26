import { createRequestContext } from '@/common/request-context/request-context.factory';
import type {
  OrganizationApiKeyPort,
  OrganizationApiKeyRecord,
} from '@/modules/identity/api-keys/application/organization-api-key.port';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';
import { ListOrganizationApiKeys } from './list-organization-api-keys';

const context = createRequestContext({
  requestId: 'req_01J00000000000000000000000',
  receivedAt: new Date('2026-09-24T12:00:00.000Z'),
  deadlineMs: 5_000,
  userId: 'usr_01J00000000000000000000001',
  environment: 'production' as const,
  organizationId: 'org_acme',
  scopes: [],
});

function keyRecord(id: string, createdAt: Date): OrganizationApiKeyRecord {
  return {
    apiKeyId: id,
    name: `Key ${id}`,
    keyPrefix: 'aihub_prod_abcd',
    scopes: ['writing.grade'],
    allowedEnvironments: ['production'],
    status: 'active',
    expiresAt: null,
    lastUsedAt: null,
    createdAt,
    createdByUsername: null,
    lastRotatedByUsername: null,
  };
}

describe('ListOrganizationApiKeys', () => {
  let membershipPort: jest.Mocked<
    Pick<OrganizationMembershipPort, 'resolveMembership'>
  >;
  let apiKeyPort: jest.Mocked<Pick<OrganizationApiKeyPort, 'listApiKeys'>>;
  let useCase: ListOrganizationApiKeys;

  beforeEach(() => {
    membershipPort = {
      resolveMembership: jest.fn().mockResolvedValue({
        kind: 'active',
        membership: {
          organizationId: 'org_acme',
          userAccountId: 'usr_01J00000000000000000000001',
          role: 'owner',
          status: 'active',
          organizationStatus: 'active',
        },
      }),
    };
    apiKeyPort = {
      listApiKeys: jest.fn().mockResolvedValue([]),
    };
    useCase = new ListOrganizationApiKeys(membershipPort, apiKeyPort);
  });

  it('queries the store with limit + 1 to detect a following page', async () => {
    apiKeyPort.listApiKeys.mockResolvedValue([
      keyRecord('ak_01', new Date('2026-09-24T12:00:00.000Z')),
    ]);

    const page = await useCase.list({
      context,
      userId: 'usr_01J00000000000000000000001',
      organizationId: 'org_acme',
      limit: 10,
    });

    const call = apiKeyPort.listApiKeys.mock.calls[0]?.[0];
    expect(call?.limit).toBe(11);
    expect(page.keys).toHaveLength(1);
    expect(page.next).toBeUndefined();
  });

  it('slices to limit and returns the next position when more rows exist', async () => {
    const d1 = new Date('2026-09-24T12:00:00.000Z');
    const d2 = new Date('2026-09-24T11:00:00.000Z');
    const d3 = new Date('2026-09-24T10:00:00.000Z');

    apiKeyPort.listApiKeys.mockResolvedValue([
      keyRecord('ak_01', d1),
      keyRecord('ak_02', d2),
      keyRecord('ak_03', d3),
    ]);

    const page = await useCase.list({
      context,
      userId: 'usr_01J00000000000000000000001',
      organizationId: 'org_acme',
      limit: 2,
    });

    expect(page.keys).toHaveLength(2);
    expect(page.keys[0]?.id).toBe('ak_01');
    expect(page.keys[1]?.id).toBe('ak_02');
    expect(page.next).toEqual({
      createdAt: d2.toISOString(),
      id: 'ak_02',
    });
  });

  it('forwards the after position to the store', async () => {
    const after = {
      createdAt: new Date('2026-09-24T11:00:00.000Z'),
      id: 'ak_02',
    };

    await useCase.list({
      context,
      userId: 'usr_01J00000000000000000000001',
      organizationId: 'org_acme',
      after,
      limit: 10,
    });

    const call = apiKeyPort.listApiKeys.mock.calls[0]?.[0];
    expect(call?.after).toEqual(after);
  });

  it('returns an empty page with no next for an empty inventory', async () => {
    const page = await useCase.list({
      context,
      userId: 'usr_01J00000000000000000000001',
      organizationId: 'org_acme',
      limit: 10,
    });

    expect(page).toEqual({ keys: [] });
  });
});
