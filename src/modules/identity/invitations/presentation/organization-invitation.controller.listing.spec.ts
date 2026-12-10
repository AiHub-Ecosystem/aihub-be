import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import {
  INVITE_URL,
  ORGANIZATION_ID,
  OrganizationInvitationHarness,
  REQUEST_ID,
  USER_ID,
  expectErrorCode,
  invitationListBody,
} from '../../../../../test/support/identity/organization-invitation.controller.spec-support';

describe('Organization invitation HTTP flow', () => {
  const harness = new OrganizationInvitationHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('lets an admin invite an ordinary member', async () => {
    harness.callerRole = 'admin';

    const response = await harness.invite({
      email: 'invitee@example.com',
      role: 'member',
    });

    expect(response.statusCode).toBe(201);
  });

  it('lists redacted actionable invitations for an owner', async () => {
    harness.invitations.listOpenInvitations.mockResolvedValue([
      {
        invitationId: 'oiv_01J00000000000000000000000',
        email: 'invitee@example.com',
        role: 'admin',
        invitedByUsername: 'owner',
        createdAt: new Date('2026-09-21T11:00:00.000Z'),
        expiresAt: new Date('2026-09-22T11:00:00.000Z'),
      },
    ]);

    const response = await harness.list();

    expect(response.statusCode).toBe(200);
    expect(invitationListBody(response)).toEqual({
      data: {
        invitations: [
          {
            invitation_id: 'oiv_01J00000000000000000000000',
            email: 'invitee@example.com',
            role: 'admin',
            invited_by_username: 'owner',
            created_at: '2026-09-21T11:00:00.000Z',
            expires_at: '2026-09-22T11:00:00.000Z',
            status: 'pending',
          },
        ],
        next_cursor: null,
      },
      meta: { request_id: REQUEST_ID },
    });
    expect(response.payload).not.toContain(USER_ID);
    expect(response.payload).not.toContain('token');
    const listInput =
      harness.invitations.listOpenInvitations.mock.calls[0]?.[0];
    if (listInput === undefined) throw new Error('expected an invitation read');
    expect(listInput.context.organizationId).toBe(ORGANIZATION_ID);
    expect(listInput.userId).toBe(USER_ID);
    expect(listInput.organizationId).toBe(ORGANIZATION_ID);
    expect(listInput.now).toBeInstanceOf(Date);
  });

  it('lists the same invitation metadata for an admin', async () => {
    harness.callerRole = 'admin';
    harness.invitations.listOpenInvitations.mockResolvedValue([
      {
        invitationId: 'oiv_01J00000000000000000000000',
        email: 'invitee@example.com',
        role: 'member',
        invitedByUsername: 'owner',
        createdAt: new Date('2026-09-21T11:00:00.000Z'),
        expiresAt: new Date('2026-09-22T11:00:00.000Z'),
      },
    ]);

    const response = await harness.list();

    expect(response.statusCode).toBe(200);
    const body = invitationListBody(response);
    expect(body.data.next_cursor).toBeNull();
    const invitation = body.data.invitations[0];
    if (invitation === undefined) throw new Error('expected an invitation');
    expect(invitation).toMatchObject({
      role: 'member',
      status: 'pending',
    });
  });

  it('returns an empty successful listing', async () => {
    const response = await harness.list();

    expect(response.statusCode).toBe(200);
    expect(invitationListBody(response)).toEqual({
      data: { invitations: [], next_cursor: null },
      meta: { request_id: REQUEST_ID },
    });
  });

  it('accepts limit and cursor and returns next_cursor when another page exists', async () => {
    const d1 = new Date('2026-09-21T12:00:00.000Z');
    const d2 = new Date('2026-09-21T11:00:00.000Z');
    const d3 = new Date('2026-09-21T10:00:00.000Z');

    harness.invitations.listOpenInvitations.mockResolvedValue([
      {
        invitationId: 'oiv_01J00000000000000000000001',
        email: 'invitee1@example.com',
        role: 'member',
        invitedByUsername: 'owner',
        createdAt: d1,
        expiresAt: new Date(d1.getTime() + 86400000),
      },
      {
        invitationId: 'oiv_01J00000000000000000000002',
        email: 'invitee2@example.com',
        role: 'member',
        invitedByUsername: 'owner',
        createdAt: d2,
        expiresAt: new Date(d2.getTime() + 86400000),
      },
      {
        invitationId: 'oiv_01J00000000000000000000003',
        email: 'invitee3@example.com',
        role: 'member',
        invitedByUsername: 'owner',
        createdAt: d3,
        expiresAt: new Date(d3.getTime() + 86400000),
      },
    ]);

    const cursor = encodeCursor(
      {
        createdAt: '2026-09-21T13:00:00.000Z',
        id: 'oiv_01J00000000000000000000000',
      },
      { organizationId: ORGANIZATION_ID },
    );

    const response = await harness.list(
      { authorization: 'Bearer valid.token.value' },
      `${INVITE_URL}?limit=2&cursor=${cursor}`,
    );

    expect(response.statusCode).toBe(200);
    const body = invitationListBody(response);
    expect(body.data.invitations).toHaveLength(2);
    expect(body.data.next_cursor).toBe(
      encodeCursor(
        {
          createdAt: d2.toISOString(),
          id: 'oiv_01J00000000000000000000002',
        },
        { organizationId: ORGANIZATION_ID },
      ),
    );

    const listInput =
      harness.invitations.listOpenInvitations.mock.calls[0]?.[0];
    expect(listInput?.limit).toBe(3);
    expect(listInput?.after).toEqual({
      createdAt: new Date('2026-09-21T13:00:00.000Z'),
      id: 'oiv_01J00000000000000000000000',
    });
  });

  it('rejects an invalid limit with 400 INVALID_REQUEST', async () => {
    const response = await harness.list(
      { authorization: 'Bearer valid.token.value' },
      `${INVITE_URL}?limit=0`,
    );

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it('rejects an invalid cursor with 400 INVALID_REQUEST', async () => {
    const response = await harness.list(
      { authorization: 'Bearer valid.token.value' },
      `${INVITE_URL}?cursor=invalid-cursor`,
    );

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it('rejects a cursor from another organization with 400 INVALID_REQUEST', async () => {
    const cursor = encodeCursor(
      {
        createdAt: '2026-09-21T12:00:00.000Z',
        id: 'oiv_01J00000000000000000000001',
      },
      { organizationId: 'org_other' },
    );

    const response = await harness.list(
      { authorization: 'Bearer valid.token.value' },
      `${INVITE_URL}?cursor=${cursor}`,
    );

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });
});
