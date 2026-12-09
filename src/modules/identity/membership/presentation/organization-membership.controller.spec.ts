import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { AppError } from '@/common/errors/app-error';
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
import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import { rosterCursorScope } from './organization-roster-query';

const ORGANIZATION_ROSTER_PATH =
  PUBLIC_ROUTES['organizations.me.members.list'].path;
const USER_ID = 'usr_01J00000000000000000000000';
const ORGANIZATION_ID = 'org_acme';
const ORGANIZATION_MEMBERS_PATH = PUBLIC_ROUTES[
  'organizations.members.list'
].path.replace(':organizationId', ORGANIZATION_ID);
const MUTATION_URL = `/v1/organizations/${ORGANIZATION_ID}/members/bob`;

function rosterBody(response: { json(): unknown }) {
  return Value.Parse(OrganizationRosterResponseSchema, response.json());
}

function membersBody(response: { json(): unknown }) {
  return Value.Parse(OrganizationMembershipListResponseSchema, response.json());
}

function mutationBody(response: { json(): unknown }) {
  return Value.Parse(
    OrganizationMembershipMutationResponseSchema,
    response.json(),
  );
}

const roster: readonly OrganizationRosterOrganization[] = [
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

describe('Organization membership HTTP flow', () => {
  let app: NestFastifyApplication;
  let membership: jest.Mocked<
    OrganizationMembershipPort & OrganizationMembershipListPort
  >;
  let mutation: jest.Mocked<OrganizationMembershipMutationPort>;
  let accountStatus: 'active' | 'disabled' = 'active';
  let verifier: UserAccessTokenVerifierPort;

  beforeAll(async () => {
    membership = {
      resolveMembership: jest.fn(),
      listRoster: jest.fn(async (_input: ListRosterInput) => ({
        organizations: roster,
      })),
      listOrganizationMembers: jest.fn(),
      changeRole: jest.fn(),
      disable: jest.fn(),
      transfer: jest.fn(),
    };
    mutation = {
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
    verifier = {
      verify: async (token: string) => {
        if (token !== 'valid.token.value') {
          throw new Error('invalid token');
        }
        return verifiedUserAccessToken(USER_ID, 'jti_01');
      },
    };

    const userAccounts = userAccountStatus(() => accountStatus);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ORGANIZATION_MEMBERSHIP)
      .useValue(membership)
      .overrideProvider(ORGANIZATION_MEMBERSHIP_MUTATION)
      .useValue(mutation)
      .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
      .useValue(verifier)
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(userAccounts)
      .overrideProvider(USER_ACCESS_TOKEN_REVOCATION_RECORD)
      .useValue(NO_USER_ACCESS_TOKEN_REVOCATIONS)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => 'req_01J00000000000000000000000' }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    accountStatus = 'active';
    membership.listRoster.mockResolvedValue({ organizations: roster });
    membership.listOrganizationMembers.mockResolvedValue({
      kind: 'authorized',
      members: [
        { username: 'alice', role: 'owner', status: 'active' },
        { username: 'bob', role: 'member', status: 'active' },
      ],
    });
    mutation.changeRole.mockClear();
    mutation.disable.mockClear();
    mutation.transfer.mockClear();
    jest.clearAllMocks();
  });

  function rosterRequest(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url: string = ORGANIZATION_ROSTER_PATH,
  ) {
    return app.inject({
      method: 'GET',
      url,
      headers,
    });
  }

  function membersRequest(
    url = ORGANIZATION_MEMBERS_PATH,
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
  ) {
    return app.inject({
      method: 'GET',
      url,
      headers,
    });
  }

  function mutationRequest(
    method: 'PATCH' | 'DELETE' | 'POST',
    url = MUTATION_URL,
    payload?: object,
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
  ) {
    return app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
  }

  it('returns the redacted grouped roster through the Bearer boundary', async () => {
    const response = await rosterRequest();

    expect(response.statusCode).toBe(200);
    expect(rosterBody(response)).toEqual({
      data: {
        organizations: [
          {
            organization_id: 'org_acme',
            name: 'Acme',
            status: 'active',
            entitlements: ['writing'],
            identity_configured: true,
            membership: { role: 'owner' },
            member_count: 2,
            members: [
              { username: 'alice', role: 'owner' },
              { username: 'bob', role: 'member' },
            ],
          },
          {
            organization_id: 'org_suspended',
            name: 'Suspended',
            status: 'suspended',
            entitlements: ['writing', 'speaking'],
            identity_configured: false,
            membership: { role: 'member' },
            member_count: 1,
            members: [{ username: 'alice', role: 'member' }],
          },
        ],
        next_cursor: null,
      },
      meta: { request_id: 'req_01J00000000000000000000000' },
    });
    expect(response.payload).not.toContain(USER_ID);
    expect(response.payload).not.toContain('@');
    const rosterCall = membership.listRoster.mock.calls[0]?.[0];
    expect(rosterCall?.userId).toBe(USER_ID);
    expect(rosterCall?.context.userId).toBe(USER_ID);
  });

  it('allows an admin to read the same redacted roster shape', async () => {
    membership.listRoster.mockResolvedValue({
      organizations: [
        {
          organizationId: 'org_admin',
          name: 'Admin Org',
          status: 'active',
          entitlements: ['writing'],
          identityConfigured: true,
          membershipRole: 'admin',
          memberCount: 2,
          members: [
            { username: 'alice', role: 'owner' },
            { username: 'carol', role: 'admin' },
          ],
        },
      ],
    });

    const response = await rosterRequest();

    expect(response.statusCode).toBe(200);
    expect(response.json<unknown>()).toMatchObject({
      data: {
        organizations: [
          {
            organization_id: 'org_admin',
            entitlements: ['writing'],
            identity_configured: true,
            membership: { role: 'admin' },
            members: [
              { username: 'alice', role: 'owner' },
              { username: 'carol', role: 'admin' },
            ],
          },
        ],
      },
    });
  });

  it('returns an empty roster for an authenticated account without memberships', async () => {
    membership.listRoster.mockResolvedValue({ organizations: [] });

    const response = await rosterRequest();

    expect(response.statusCode).toBe(200);
    expect(rosterBody(response)).toEqual({
      data: { organizations: [], next_cursor: null },
      meta: { request_id: 'req_01J00000000000000000000000' },
    });
  });

  it('refuses an undeclared organization member-list query parameter', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `${ORGANIZATION_MEMBERS_PATH}?unexpected=value`,
      headers: { authorization: 'Bearer valid.token.value' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Request failed validation',
        retryable: false,
      },
    });
  });

  describe('GET /v1/organizations/:organizationId/members pagination', () => {
    it('returns the members list with next_cursor null on the last page', async () => {
      membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [
          { username: 'alice', role: 'owner', status: 'active' },
          { username: 'bob', role: 'member', status: 'active' },
        ],
      });

      const response = await membersRequest();

      expect(response.statusCode).toBe(200);
      const body = membersBody(response);
      expect(body.data.members).toEqual([
        { username: 'alice', role: 'owner', status: 'active' },
        { username: 'bob', role: 'member', status: 'active' },
      ]);
      expect(body.data.next_cursor).toBeNull();
      const call = membership.listOrganizationMembers.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        status: 'active',
        limit: 101,
      });
    });

    it('returns next_cursor when more rows exist beyond limit', async () => {
      membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [
          { username: 'alice', role: 'owner', status: 'active' },
          { username: 'bob', role: 'member', status: 'active' },
          { username: 'carol', role: 'member', status: 'active' },
        ],
      });

      const response = await membersRequest(
        `${ORGANIZATION_MEMBERS_PATH}?limit=2`,
      );

      expect(response.statusCode).toBe(200);
      const body = membersBody(response);
      expect(body.data.members).toHaveLength(2);
      expect(body.data.members.map((m) => m.username)).toEqual([
        'alice',
        'bob',
      ]);
      expect(typeof body.data.next_cursor).toBe('string');
      expect(body.data.next_cursor).toBeTruthy();
    });

    it('resumes from next_cursor on subsequent request', async () => {
      membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [
          { username: 'alice', role: 'owner', status: 'active' },
          { username: 'bob', role: 'member', status: 'active' },
          { username: 'carol', role: 'member', status: 'active' },
        ],
      });

      const firstResponse = await membersRequest(
        `${ORGANIZATION_MEMBERS_PATH}?limit=2`,
      );
      const cursor = membersBody(firstResponse).data.next_cursor;
      expect(cursor).toBeTruthy();

      membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [{ username: 'carol', role: 'member', status: 'active' }],
      });

      const secondResponse = await membersRequest(
        `${ORGANIZATION_MEMBERS_PATH}?limit=2&cursor=${encodeURIComponent(cursor as string)}`,
      );

      expect(secondResponse.statusCode).toBe(200);
      const lastCall =
        membership.listOrganizationMembers.mock.calls[
          membership.listOrganizationMembers.mock.calls.length - 1
        ]?.[0];
      expect(lastCall).toMatchObject({
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        status: 'active',
        after: 'bob',
        limit: 3,
      });
    });

    it.each([
      ['zero limit', `${ORGANIZATION_MEMBERS_PATH}?limit=0`],
      ['negative limit', `${ORGANIZATION_MEMBERS_PATH}?limit=-5`],
      ['limit above 500', `${ORGANIZATION_MEMBERS_PATH}?limit=501`],
      ['non-numeric limit', `${ORGANIZATION_MEMBERS_PATH}?limit=fifty`],
      [
        'malformed cursor',
        `${ORGANIZATION_MEMBERS_PATH}?cursor=invalid!cursor`,
      ],
      [
        'mismatched status cursor',
        `${ORGANIZATION_MEMBERS_PATH}?status=disabled&cursor=${encodeURIComponent(
          encodeCursor(
            { username: 'bob' },
            { organizationId: ORGANIZATION_ID, status: 'active' },
          ),
        )}`,
      ],
      [
        'mismatched organization cursor',
        `${ORGANIZATION_MEMBERS_PATH}?cursor=${encodeURIComponent(
          encodeCursor(
            { username: 'bob' },
            { organizationId: 'org_other', status: 'active' },
          ),
        )}`,
      ],
    ])('refuses %s with 400 INVALID_REQUEST', async (_label, url) => {
      const response = await membersRequest(url);

      expect(response.statusCode).toBe(400);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Request failed validation',
        },
      });
    });
  });

  it.each<readonly [string, 'PUT' | 'DELETE', string]>([
    ['a management route', 'PUT', ORGANIZATION_ROSTER_PATH],
    ['a graded route', 'DELETE', OPERATION_CATALOG['writing.task1.grade'].path],
  ])(
    'answers 404 NOT_FOUND, with no Allow header, to a wrong method on %s',
    async (_kind, method, url) => {
      const response = await app.inject({
        method,
        url,
        headers: { authorization: 'Bearer valid.token.value' },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'NOT_FOUND', message: 'Resource not found' },
      });
      expect(response.headers.allow).toBeUndefined();
    },
  );

  it('requires the User Access JWT and emits the Bearer challenge', async () => {
    const response = await rosterRequest({});

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects a malformed Bearer token before reading memberships', async () => {
    const response = await rosterRequest({
      authorization: 'Bearer malformed-token',
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects alternate query token sources even with a valid Bearer token', async () => {
    const response = await rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?access_token=alternate`,
    );

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects client-supplied tenant and user selectors', async () => {
    const response = await rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?organization_id=org_other&user_id=usr_other`,
    );

    expect(response.statusCode).toBe(400);
    expect(membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('reads the first page at the default size of 100 Organizations', async () => {
    await rosterRequest();

    const call = membership.listRoster.mock.calls[0]?.[0];
    expect(call?.limit).toBe(100);
    expect(call?.after).toBeUndefined();
  });

  it('turns the next Organization into an opaque cursor that resumes after it', async () => {
    membership.listRoster.mockResolvedValue({
      organizations: roster,
      next: 'org_suspended',
    });

    const first = rosterBody(await rosterRequest());
    const cursor = first.data.next_cursor;
    expect(typeof cursor).toBe('string');
    expect(cursor).not.toContain('org_suspended');

    membership.listRoster.mockResolvedValue({ organizations: [] });
    const second = await rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?limit=1&cursor=${String(cursor)}`,
    );

    expect(second.statusCode).toBe(200);
    expect(membership.listRoster.mock.calls[1]?.[0]).toMatchObject({
      limit: 1,
      after: 'org_suspended',
    });
  });

  it.each(['0', '101', '-1', 'ten', '1.5'])(
    'rejects limit=%s rather than clamping it',
    async (limit) => {
      const response = await rosterRequest(
        { authorization: 'Bearer valid.token.value' },
        `${ORGANIZATION_ROSTER_PATH}?limit=${limit}`,
      );

      expect(response.statusCode).toBe(400);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
      expect(membership.listRoster.mock.calls).toHaveLength(0);
    },
  );

  it.each(['', 'not-a-cursor', '!!!'])(
    'rejects the malformed cursor %p',
    async (cursor) => {
      const response = await rosterRequest(
        { authorization: 'Bearer valid.token.value' },
        `${ORGANIZATION_ROSTER_PATH}?cursor=${cursor}`,
      );

      expect(response.statusCode).toBe(400);
      expect(membership.listRoster.mock.calls).toHaveLength(0);
    },
  );

  it('rejects a cursor minted for another caller', async () => {
    const foreign = encodeCursor(
      { organizationId: 'org_acme' },
      rosterCursorScope('usr_someone_else'),
    );

    const response = await rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?cursor=${foreign}`,
    );

    expect(response.statusCode).toBe(400);
    expect(membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('fails closed when the membership store is unavailable', async () => {
    membership.listRoster.mockRejectedValue(
      new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Identity store is unavailable',
        retryable: false,
      }),
    );

    const response = await rosterRequest();

    expect(response.statusCode).toBe(500);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(response.payload).not.toContain('Acme');
  });

  it('rejects a disabled User Account before reading memberships', async () => {
    accountStatus = 'disabled';

    const response = await rosterRequest();

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_USER_ACCESS_TOKEN_INVALID' },
    });
    expect(membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects a disabled User Account before membership mutation', async () => {
    accountStatus = 'disabled';

    const response = await mutationRequest('DELETE');

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_USER_ACCESS_TOKEN_INVALID' },
    });
    expect(mutation.disable.mock.calls).toHaveLength(0);
  });

  it('changes a member role through the Bearer management boundary', async () => {
    const response = await mutationRequest('PATCH', MUTATION_URL, {
      role: 'admin',
    });

    expect(response.statusCode).toBe(200);
    expect(mutationBody(response)).toEqual({
      data: {
        organization_id: ORGANIZATION_ID,
        username: 'bob',
        role: 'admin',
        status: 'active',
      },
      meta: { request_id: 'req_01J00000000000000000000000' },
    });
    const changeCall = mutation.changeRole.mock.calls[0]?.[0];
    expect(changeCall?.userId).toBe(USER_ID);
    expect(changeCall?.organizationId).toBe(ORGANIZATION_ID);
    expect(changeCall?.username).toBe('bob');
    expect(changeCall?.role).toBe('admin');
    expect(changeCall?.context.organizationId).toBe(ORGANIZATION_ID);
  });

  it('surfaces the disabled member’s handled API keys for review', async () => {
    mutation.disable.mockImplementationOnce(async (input) => ({
      organizationId: input.organizationId,
      username: input.username,
      role: 'member' as const,
      status: 'disabled' as const,
      handledApiKeys: [
        { id: 'key_1', name: 'CI key', keyPrefix: 'ak_live_01' },
      ],
    }));

    const response = await mutationRequest('DELETE');

    expect(response.statusCode).toBe(200);
    expect(mutationBody(response).data).toEqual({
      organization_id: ORGANIZATION_ID,
      username: 'bob',
      role: 'member',
      status: 'disabled',
      handled_api_keys: [
        { id: 'key_1', name: 'CI key', key_prefix: 'ak_live_01' },
      ],
    });
  });

  it('disables a member through DELETE and returns the durable state', async () => {
    const response = await mutationRequest('DELETE');

    expect(response.statusCode).toBe(200);
    expect(mutationBody(response).data).toEqual({
      organization_id: ORGANIZATION_ID,
      username: 'bob',
      role: 'member',
      status: 'disabled',
    });
    expect(mutation.disable.mock.calls).toContainEqual([
      expect.objectContaining({
        userId: USER_ID,
        organizationId: ORGANIZATION_ID,
        username: 'bob',
      }),
    ]);
  });

  it('transfers ownership through the dedicated command without a request body', async () => {
    const response = await mutationRequest('POST', `${MUTATION_URL}/transfer`);

    expect(response.statusCode).toBe(200);
    expect(mutationBody(response).data).toEqual({
      organization_id: ORGANIZATION_ID,
      username: 'bob',
      role: 'owner',
      status: 'active',
    });
    expect(mutation.transfer.mock.calls).toContainEqual([
      expect.objectContaining({
        userId: USER_ID,
        organizationId: ORGANIZATION_ID,
        username: 'bob',
      }),
    ]);
  });

  it.each([
    ['missing role', {}],
    ['owner promotion', { role: 'owner' }],
    ['unexpected field', { role: 'admin', status: 'active' }],
  ])('rejects %s before calling the mutation port', async (_label, payload) => {
    const response = await mutationRequest('PATCH', MUTATION_URL, payload);

    expect(response.statusCode).toBe(400);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(mutation.changeRole.mock.calls).toHaveLength(0);
  });

  it('rejects a transfer request body before calling the mutation port', async () => {
    const response = await mutationRequest('POST', `${MUTATION_URL}/transfer`, {
      role: 'owner',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(mutation.transfer.mock.calls).toHaveLength(0);
  });

  it('requires Bearer authentication before reaching membership mutations', async () => {
    const response = await mutationRequest(
      'DELETE',
      MUTATION_URL,
      undefined,
      {},
    );

    expect(response.statusCode).toBe(401);
    expect(mutation.disable.mock.calls).toHaveLength(0);
  });
});
