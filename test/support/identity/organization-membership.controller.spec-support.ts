import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import {
  OrganizationMembershipListResponseSchema,
  OrganizationMembershipMutationResponseSchema,
  OrganizationRosterResponseSchema,
} from '@/contracts/organization/membership';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import {
  NO_USER_ACCESS_TOKEN_REVOCATIONS,
  verifiedUserAccessToken,
} from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { userAccountStatus } from '@/modules/auth/testing/stubs/user-account-status.stub';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import {
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import type { OrganizationMembershipListPort } from '@/modules/identity/membership/application/organization-membership-list.port';
import {
  ORGANIZATION_MEMBERSHIP_MUTATION,
  type OrganizationMembershipMutationPort,
} from '@/modules/identity/membership/application/organization-membership-mutation.port';
import {
  type ListRosterInput,
  ORGANIZATION_MEMBERSHIP,
  type OrganizationMembershipPort,
  type OrganizationRosterOrganization,
} from '@/modules/identity/membership/application/organization-membership.port';

export const ORGANIZATION_ROSTER_PATH =
  PUBLIC_ROUTES['organizations.me.members.list'].path;
export const USER_ID = 'usr_01J00000000000000000000000';
export const ORGANIZATION_ID = 'org_acme';
export const ORGANIZATION_MEMBERS_PATH = PUBLIC_ROUTES[
  'organizations.members.list'
].path.replace(':organizationId', ORGANIZATION_ID);
export const MUTATION_URL = `/v1/organizations/${ORGANIZATION_ID}/members/bob`;

export function rosterBody(response: { json(): unknown }) {
  return Value.Parse(OrganizationRosterResponseSchema, response.json());
}

export function membersBody(response: { json(): unknown }) {
  return Value.Parse(OrganizationMembershipListResponseSchema, response.json());
}

export function mutationBody(response: { json(): unknown }) {
  return Value.Parse(
    OrganizationMembershipMutationResponseSchema,
    response.json(),
  );
}

export const roster: readonly OrganizationRosterOrganization[] = [
  {
    organizationId: 'org_acme',
    name: 'Acme',
    status: 'active',
    entitlements: ['writing'],
    identityConfigured: true,
    membershipRole: 'owner',
    memberCount: 2,
    members: [
      { username: 'alice', role: 'owner' },
      { username: 'bob', role: 'member' },
    ],
  },
  {
    organizationId: 'org_suspended',
    name: 'Suspended',
    status: 'suspended',
    entitlements: ['writing', 'speaking'],
    identityConfigured: false,
    membershipRole: 'member',
    memberCount: 1,
    members: [{ username: 'alice', role: 'member' }],
  },
];

export class OrganizationMembershipHarness {
  app!: NestFastifyApplication;
  membership!: jest.Mocked<
    OrganizationMembershipPort & OrganizationMembershipListPort
  >;
  mutation!: jest.Mocked<OrganizationMembershipMutationPort>;
  accountStatus: 'active' | 'disabled' = 'active';
  verifier!: UserAccessTokenVerifierPort;

  async init(): Promise<void> {
    this.membership = {
      resolveMembership: jest.fn(),
      listRoster: jest.fn(async (_input: ListRosterInput) => ({
        organizations: roster,
      })),
      listOrganizationMembers: jest.fn(),
      changeRole: jest.fn(),
      disable: jest.fn(),
      transfer: jest.fn(),
    };
    this.mutation = {
      changeRole: jest.fn(async (input) => ({
        organizationId: input.organizationId,
        username: input.username,
        role: input.role,
        status: 'active' as const,
      })),
      disable: jest.fn(async (input) => ({
        organizationId: input.organizationId,
        username: input.username,
        role: 'member' as const,
        status: 'disabled' as const,
      })),
      transfer: jest.fn(async (input) => ({
        organizationId: input.organizationId,
        username: input.username,
        role: 'owner' as const,
        status: 'active' as const,
      })),
    };
    this.verifier = {
      verify: async (token: string) => {
        if (token !== 'valid.token.value') {
          throw new Error('invalid token');
        }
        return verifiedUserAccessToken(USER_ID, 'jti_01');
      },
    };

    const userAccounts = userAccountStatus(() => this.accountStatus);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ORGANIZATION_MEMBERSHIP)
      .useValue(this.membership)
      .overrideProvider(ORGANIZATION_MEMBERSHIP_MUTATION)
      .useValue(this.mutation)
      .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
      .useValue(this.verifier)
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(userAccounts)
      .overrideProvider(USER_ACCESS_TOKEN_REVOCATION_RECORD)
      .useValue(NO_USER_ACCESS_TOKEN_REVOCATIONS)
      .compile();

    this.app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => 'req_01J00000000000000000000000' }),
    );
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.accountStatus = 'active';
    this.membership.listRoster.mockResolvedValue({ organizations: roster });
    this.membership.listOrganizationMembers.mockResolvedValue({
      kind: 'authorized',
      members: [
        { username: 'alice', role: 'owner', status: 'active' },
        { username: 'bob', role: 'member', status: 'active' },
      ],
    });
    this.mutation.changeRole.mockClear();
    this.mutation.disable.mockClear();
    this.mutation.transfer.mockClear();
    jest.clearAllMocks();
  }

  rosterRequest(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url: string = ORGANIZATION_ROSTER_PATH,
  ) {
    return this.app.inject({
      method: 'GET',
      url,
      headers,
    });
  }

  membersRequest(
    url = ORGANIZATION_MEMBERS_PATH,
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
  ) {
    return this.app.inject({
      method: 'GET',
      url,
      headers,
    });
  }

  mutationRequest(
    method: 'PATCH' | 'DELETE' | 'POST',
    url = MUTATION_URL,
    payload?: object,
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
  ) {
    return this.app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
  }
}
