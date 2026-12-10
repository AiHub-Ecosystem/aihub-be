import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import {
  ORGANIZATION_ID,
  ORGANIZATION_MEMBERS_PATH,
  OrganizationMembershipHarness,
  USER_ID,
  membersBody,
  rosterBody,
} from '../../../../../test/support/identity/organization-membership.controller.spec-support';

describe('Organization membership HTTP flow', () => {
  const harness = new OrganizationMembershipHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('returns the redacted grouped roster through the Bearer boundary', async () => {
    const response = await harness.rosterRequest();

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
    const rosterCall = harness.membership.listRoster.mock.calls[0]?.[0];
    expect(rosterCall?.userId).toBe(USER_ID);
    expect(rosterCall?.context.userId).toBe(USER_ID);
  });

  it('allows an admin to read the same redacted roster shape', async () => {
    harness.membership.listRoster.mockResolvedValue({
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

    const response = await harness.rosterRequest();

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
    harness.membership.listRoster.mockResolvedValue({ organizations: [] });

    const response = await harness.rosterRequest();

    expect(response.statusCode).toBe(200);
    expect(rosterBody(response)).toEqual({
      data: { organizations: [], next_cursor: null },
      meta: { request_id: 'req_01J00000000000000000000000' },
    });
  });

  it('refuses an undeclared organization member-list query parameter', async () => {
    const response = await harness.app.inject({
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
      harness.membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [
          { username: 'alice', role: 'owner', status: 'active' },
          { username: 'bob', role: 'member', status: 'active' },
        ],
      });

      const response = await harness.membersRequest();

      expect(response.statusCode).toBe(200);
      const body = membersBody(response);
      expect(body.data.members).toEqual([
        { username: 'alice', role: 'owner', status: 'active' },
        { username: 'bob', role: 'member', status: 'active' },
      ]);
      expect(body.data.next_cursor).toBeNull();
      const call =
        harness.membership.listOrganizationMembers.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        status: 'active',
        limit: 101,
      });
    });

    it('returns next_cursor when more rows exist beyond limit', async () => {
      harness.membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [
          { username: 'alice', role: 'owner', status: 'active' },
          { username: 'bob', role: 'member', status: 'active' },
          { username: 'carol', role: 'member', status: 'active' },
        ],
      });

      const response = await harness.membersRequest(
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
      harness.membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [
          { username: 'alice', role: 'owner', status: 'active' },
          { username: 'bob', role: 'member', status: 'active' },
          { username: 'carol', role: 'member', status: 'active' },
        ],
      });

      const firstResponse = await harness.membersRequest(
        `${ORGANIZATION_MEMBERS_PATH}?limit=2`,
      );
      const cursor = membersBody(firstResponse).data.next_cursor;
      expect(cursor).toBeTruthy();

      harness.membership.listOrganizationMembers.mockResolvedValue({
        kind: 'authorized',
        members: [{ username: 'carol', role: 'member', status: 'active' }],
      });

      const secondResponse = await harness.membersRequest(
        `${ORGANIZATION_MEMBERS_PATH}?limit=2&cursor=${encodeURIComponent(cursor as string)}`,
      );

      expect(secondResponse.statusCode).toBe(200);
      const lastCall =
        harness.membership.listOrganizationMembers.mock.calls[
          harness.membership.listOrganizationMembers.mock.calls.length - 1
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
      const response = await harness.membersRequest(url);

      expect(response.statusCode).toBe(400);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Request failed validation',
        },
      });
    });
  });
});
