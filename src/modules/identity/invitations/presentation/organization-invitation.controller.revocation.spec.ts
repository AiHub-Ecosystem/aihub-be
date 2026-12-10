import { AppError } from '@/common/errors/app-error';
import {
  type CallerOverride,
  INVITATION_ID,
  ORGANIZATION_ID,
  OrganizationInvitationHarness,
  REQUEST_ID,
  USER_ID,
  expectError,
  expectErrorCode,
} from '../../../../../test/support/identity/organization-invitation.controller.spec-support';

describe('Organization invitation HTTP flow', () => {
  const harness = new OrganizationInvitationHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('returns bodyless 204 when an owner revokes an invitation', async () => {
    const response = await harness.revoke();

    expect(response.statusCode).toBe(204);
    expect(response.payload).toBe('');
    const revokeInput = harness.invitations.revokeInvitation.mock.calls[0]?.[0];
    if (revokeInput === undefined)
      throw new Error('expected an invitation revocation');
    expect(revokeInput.context.organizationId).toBe(ORGANIZATION_ID);
    expect(revokeInput.actorUserId).toBe(USER_ID);
    expect(revokeInput.organizationId).toBe(ORGANIZATION_ID);
    expect(revokeInput.invitationId).toBe(INVITATION_ID);
    expect(revokeInput.now).toBeInstanceOf(Date);
  });

  it('keeps revocation available to an admin', async () => {
    harness.callerRole = 'admin';

    const response = await harness.revoke();

    expect(response.statusCode).toBe(204);
  });

  it.each<[string, CallerOverride]>([
    ['a non-member', { membershipExists: false }],
    ['a disabled membership', { status: 'disabled' as const }],
    ['a suspended organization', { organization: 'suspended' as const }],
  ])(
    'denies revocation for %s before reading the invitation',
    async (_label, override) => {
      harness.callerRole = override.role ?? harness.callerRole;
      harness.callerMembershipExists =
        override.membershipExists ?? harness.callerMembershipExists;
      harness.callerStatus = override.status ?? harness.callerStatus;
      harness.organizationStatus =
        override.organization ?? harness.organizationStatus;

      const response = await harness.revoke();

      expect(response.statusCode).toBe(403);
      expectError(response, {
        code: 'FORBIDDEN',
        message: 'Organization invitation revocation is forbidden',
      });
      expect(harness.invitations.revokeInvitation.mock.calls).toHaveLength(0);
    },
  );

  it('returns the safe policy denial when a member target is refused', async () => {
    harness.callerRole = 'member';
    harness.invitations.revokeInvitation.mockRejectedValue(
      new AppError({
        code: 'FORBIDDEN',
        message: 'Organization invitation revocation is forbidden',
        retryable: false,
      }),
    );

    const response = await harness.revoke();

    expect(response.statusCode).toBe(403);
    expectErrorCode(response, 'FORBIDDEN');
    expect(harness.invitations.revokeInvitation.mock.calls).toHaveLength(1);
  });

  it('rejects missing or invalid Bearer credentials before revocation', async () => {
    const missing = await harness.revoke({});
    const invalid = await harness.revoke({ authorization: 'Bearer nope' });

    expect(missing.statusCode).toBe(401);
    expect(invalid.statusCode).toBe(401);
    expect(harness.invitations.revokeInvitation.mock.calls).toHaveLength(0);
  });

  it('maps an unknown invitation to not found', async () => {
    harness.invitations.revokeInvitation.mockResolvedValue({
      kind: 'not_found',
    });

    const response = await harness.revoke();

    expect(response.statusCode).toBe(404);
    expectErrorCode(response, 'NOT_FOUND');
  });

  it.each<[string, CallerOverride]>([
    ['a member', { role: 'member' as const }],
    ['a non-member', { membershipExists: false }],
    ['a disabled membership', { status: 'disabled' as const }],
    ['a suspended organization', { organization: 'suspended' as const }],
  ])('denies %s without reading invitations', async (_label, override) => {
    harness.callerRole = override.role ?? harness.callerRole;
    harness.callerMembershipExists =
      override.membershipExists ?? harness.callerMembershipExists;
    harness.callerStatus = override.status ?? harness.callerStatus;
    harness.organizationStatus =
      override.organization ?? harness.organizationStatus;

    const response = await harness.list();

    expect(response.statusCode).toBe(403);
    expectError(response, {
      code: 'FORBIDDEN',
      message: 'Organization invitation access is forbidden',
    });
    expect(harness.invitations.listOpenInvitations.mock.calls).toHaveLength(0);
  });

  it('rejects missing or invalid Bearer credentials before reading invitations', async () => {
    const missing = await harness.list({});
    const invalid = await harness.list({ authorization: 'Bearer nope' });

    expect(missing.statusCode).toBe(401);
    expect(invalid.statusCode).toBe(401);
    expect(harness.invitations.listOpenInvitations.mock.calls).toHaveLength(0);
  });

  it('fails safely when the invitation projection cannot be read', async () => {
    harness.invitations.listOpenInvitations.mockRejectedValue(
      new Error('database unavailable'),
    );

    const response = await harness.list();

    expect(response.statusCode).toBe(500);
    expectErrorCode(response, 'INTERNAL_ERROR');
    expect(response.payload).not.toContain('database unavailable');
  });

  it.each(['owner', 'admin'] as const)(
    'forbids an admin from inviting role %s',
    async (role) => {
      harness.callerRole = 'admin';

      const response = await harness.invite({
        email: 'invitee@example.com',
        role,
      });

      expect(response.statusCode).toBe(403);
      expectError(response, {
        code: 'FORBIDDEN',
        message: 'Organization admins can only invite members',
      });
      expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
      expect(harness.emailSender.send.mock.calls).toHaveLength(0);
    },
  );

  it.each<[string, CallerOverride]>([
    ['a member', { role: 'member' as const }],
    ['a non-member', { membershipExists: false }],
    ['a disabled membership', { status: 'disabled' as const }],
    ['a suspended organization', { organization: 'suspended' as const }],
  ])('gives %s the same invite denial', async (_label, override) => {
    harness.callerRole = override.role ?? harness.callerRole;
    harness.callerMembershipExists =
      override.membershipExists ?? harness.callerMembershipExists;
    harness.callerStatus = override.status ?? harness.callerStatus;
    harness.organizationStatus =
      override.organization ?? harness.organizationStatus;

    const response = await harness.invite();

    expect({
      status: response.statusCode,
      body: response.json<unknown>(),
    }).toEqual({
      status: 403,
      body: {
        error: {
          code: 'FORBIDDEN',
          message: 'Organization invitation sending is forbidden',
          request_id: REQUEST_ID,
          retryable: false,
        },
      },
    });
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(harness.emailSender.send.mock.calls).toHaveLength(0);
  });

  it('rejects a missing Bearer credential', async () => {
    const response = await harness.invite(
      { email: 'invitee@example.com', role: 'member' },
      {},
    );

    expect(response.statusCode).toBe(401);
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('rejects an invalid Bearer credential', async () => {
    const response = await harness.invite(
      { email: 'invitee@example.com', role: 'member' },
      { authorization: 'Bearer nope' },
    );

    expect(response.statusCode).toBe(401);
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('reports a conflict when the email already holds an active membership', async () => {
    harness.invitations.createInvitation.mockResolvedValue({
      kind: 'member_exists',
    });

    const response = await harness.invite();

    expect(response.statusCode).toBe(409);
    expectErrorCode(response, 'ORGANIZATION_MEMBER_EXISTS');
    expect(harness.emailSender.send.mock.calls).toHaveLength(0);
  });

  it('keeps the conflict outcome unreachable without invite authority', async () => {
    harness.callerRole = 'member';
    harness.invitations.createInvitation.mockResolvedValue({
      kind: 'member_exists',
    });

    const response = await harness.invite();

    expect(response.statusCode).toBe(403);
  });

  it.each([
    ['a malformed email', { email: 'not-an-email', role: 'member' }],
    ['an empty email', { email: '', role: 'member' }],
    ['an unknown role', { email: 'invitee@example.com', role: 'root' }],
    ['a missing role', { email: 'invitee@example.com' }],
    ['a missing email', { role: 'member' }],
    [
      'an unexpected field',
      {
        email: 'invitee@example.com',
        role: 'member',
        status: 'active',
      },
    ],
  ])(
    'rejects %s without creating anything durable',
    async (_label, payload) => {
      const response = await harness.invite(payload);

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
      expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
      expect(harness.emailSender.send.mock.calls).toHaveLength(0);
    },
  );

  it('rejects an invalid payload before the invited email is looked up', async () => {
    harness.callerRole = 'admin';

    const response = await harness.invite({
      email: 'not-an-email',
      role: 'member',
    });

    expect(response.statusCode).toBe(400);
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('surfaces a commit failure without leaking the credential', async () => {
    harness.invitations.createInvitation.mockRejectedValue(
      new Error('outbox store unavailable'),
    );

    const response = await harness.invite();

    expect(response.statusCode).toBe(500);
    expectErrorCode(response, 'INTERNAL_ERROR');
    expect(response.payload).not.toContain('outbox store unavailable');
    expect(harness.emailSender.send.mock.calls).toHaveLength(0);
  });

  it('supersedes the open token when the caller retries', async () => {
    const first = await harness.invite();
    const second = await harness.invite();

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);

    const firstCall = harness.invitations.createInvitation.mock.calls[0]?.[0];
    const retry = harness.invitations.createInvitation.mock.calls[1]?.[0];
    expect(retry?.tokenHash).not.toBe(firstCall?.tokenHash);
    expect(retry?.email).toBe(firstCall?.email);
  });

  it('normalizes a differently-cased resend onto the same durable email', async () => {
    await harness.invite({ email: 'invitee@example.com', role: 'member' });
    await harness.invite({ email: 'INVITEE@Example.com', role: 'member' });

    const [first, second] = harness.invitations.createInvitation.mock.calls;
    expect(first?.[0].email).toBe('invitee@example.com');
    expect(second?.[0].email).toBe('invitee@example.com');
  });

  it('keeps the raw token out of captured log output', async () => {
    const written: string[] = [];
    const stdout = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
    const stderr = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });

    try {
      await harness.invite();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }

    const rawToken = harness.createInvitationCall().emailDelivery?.token;
    expect(rawToken).toBeDefined();
    expect(written.join('')).not.toContain(rawToken);
  });

  it('keeps the conflict outcome unreachable for a non-member', async () => {
    harness.callerMembershipExists = false;
    harness.invitations.createInvitation.mockResolvedValue({
      kind: 'member_exists',
    });

    const response = await harness.invite();

    expect(response.statusCode).toBe(403);
    expectErrorCode(response, 'FORBIDDEN');
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('leaves User Access JWT issuance untouched', async () => {
    const response = await harness.invite();

    expect(response.statusCode).toBe(201);
    // Inviting authorizes against durable membership; it never mints, rotates,
    // or re-scopes the caller's own credential.
    expect(harness.tokenIssuer.issue.mock.calls).toHaveLength(0);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.body).not.toContain('access_token');
    expect(harness.verifiedTokens).toEqual(['valid.token.value']);
  });
});
