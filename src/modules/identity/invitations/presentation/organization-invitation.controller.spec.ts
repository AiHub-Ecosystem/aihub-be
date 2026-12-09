import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import {
  CreateOrganizationInvitationResponseSchema,
  ListOpenOrganizationInvitationsResponseSchema,
} from '@/contracts/organization/invitation';
import {
  EMAIL_SENDER,
  type EmailProviderResponse,
  type EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { verifiedUserAccessToken } from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import type {
  UserAccessTokenIssuerPort,
  UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyExecutionInput,
  type IdempotencyReplayDecoder,
  type IdempotencyServicePort,
  type IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  type CreateOrganizationInvitationInput,
  OPEN_ORGANIZATION_INVITATION_RECORD,
  ORGANIZATION_INVITATION_CREATION_RECORD,
  ORGANIZATION_INVITATION_REVOCATION_RECORD,
  type OpenOrganizationInvitationRecord,
  type OpenOrganizationInvitationRecordPort,
  type OrganizationInvitationCreationRecordPort,
  type OrganizationInvitationRevocationRecordPort,
  type RevokeOrganizationInvitationInput,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import {
  type ListRosterInput,
  ORGANIZATION_MEMBERSHIP,
  type OrganizationMembershipPort,
  type OrganizationMembershipRole,
  type OrganizationMembershipStatus,
} from '@/modules/identity/membership/application/organization-membership.port';
import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import {
  applyTestAuthModuleOverrides,
  createTestAuthMocks,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';

const USER_ID = 'usr_01J00000000000000000000000';
const ORGANIZATION_ID = 'org_acme';
const REQUEST_ID = 'req_01J00000000000000000000000';
const INVITE_URL = `/v1/organizations/${ORGANIZATION_ID}/invitations`;
const INVITATION_ID = 'oiv_01J00000000000000000000000';
const REVOKE_URL = `${INVITE_URL}/${INVITATION_ID}`;

import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';
type CallerOverride = {
  readonly role?: OrganizationMembershipRole;
  readonly membershipExists?: boolean;
  readonly status?: OrganizationMembershipStatus;
  readonly organization?: OrganizationStatus;
};

function createdInvitationBody(response: { json(): unknown }) {
  return Value.Parse(
    CreateOrganizationInvitationResponseSchema,
    response.json(),
  );
}

function invitationListBody(response: { json(): unknown }) {
  return Value.Parse(
    ListOpenOrganizationInvitationsResponseSchema,
    response.json(),
  );
}

function expectErrorCode(response: { json(): unknown }, code: string): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

function expectError(response: { json(): unknown }, error: object): void {
  expect(response.json()).toMatchObject({ error });
}

class RateLimiterFake implements AuthRateLimiterPort {
  allowed = true;

  async check(): Promise<{ readonly allowed: boolean }> {
    return { allowed: this.allowed };
  }

  async consume(
    _input: Parameters<AuthRateLimiterPort['consume']>[0],
  ): Promise<{ readonly allowed: boolean; readonly retryAfterMs?: number }> {
    return this.allowed
      ? { allowed: true }
      : { allowed: false, retryAfterMs: 12_345 };
  }
}

describe('Organization invitation HTTP flow', () => {
  let app: NestFastifyApplication;
  let invitations: jest.Mocked<
    OrganizationInvitationCreationRecordPort &
      OpenOrganizationInvitationRecordPort &
      OrganizationInvitationRevocationRecordPort
  >;
  let membership: jest.Mocked<OrganizationMembershipPort>;
  let emailSender: jest.Mocked<EmailSenderPort>;
  let tokenIssuer: jest.Mocked<UserAccessTokenIssuerPort>;
  let idempotency: jest.Mocked<IdempotencyServicePort>;
  let rateLimiter: RateLimiterFake;
  let verifiedTokens: string[];

  let callerRole: OrganizationMembershipRole = 'owner';
  let callerStatus: OrganizationMembershipStatus = 'active';
  let callerMembershipExists = true;
  let organizationStatus: OrganizationStatus = 'active';

  beforeAll(async () => {
    membership = {
      resolveMembership: jest.fn(async ({ organizationId, userId }) => {
        if (!callerMembershipExists) {
          return { kind: 'missing' as const };
        }
        const record = {
          organizationId,
          userId,
          organizationStatus,
          role: callerRole,
          status: callerStatus,
        };
        return callerStatus === 'active'
          ? { kind: 'active' as const, membership: record }
          : { kind: 'disabled' as const, membership: record };
      }),
      listRoster: jest.fn(async (_input: ListRosterInput) => ({
        organizations: [],
      })),
      changeRole: jest.fn(),
      disable: jest.fn(),
      transfer: jest.fn(),
    };
    invitations = {
      createInvitation: jest.fn(
        async (_input: CreateOrganizationInvitationInput) =>
          ({ kind: 'created' }) as const,
      ),
      listOpenInvitations: jest.fn(
        async (
          _input,
        ): Promise<readonly OpenOrganizationInvitationRecord[]> => [],
      ),
      revokeInvitation: jest.fn(
        async (_input: RevokeOrganizationInvitationInput) => ({
          kind: 'closed' as const,
        }),
      ),
    };
    emailSender = {
      send: jest.fn(
        async (
          _message: Parameters<EmailSenderPort['send']>[0],
        ): Promise<EmailProviderResponse> => ({
          status: 202,
          retryAfter: undefined,
        }),
      ),
    };

    idempotency = {
      execute: jest.fn(),
    } as jest.Mocked<IdempotencyServicePort>;
    rateLimiter = new RateLimiterFake();
    verifiedTokens = [];
    const verifier: UserAccessTokenVerifierPort = {
      verify: async (token: string) => {
        verifiedTokens.push(token);
        if (token !== 'valid.token.value') {
          throw new Error('invalid token');
        }
        return verifiedUserAccessToken(USER_ID, 'jti_01');
      },
    };

    const authMocks = createTestAuthMocks({ verifier });
    tokenIssuer = authMocks.tokenIssuer;

    const moduleBuilder = Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ORGANIZATION_INVITATION_CREATION_RECORD)
      .useValue(invitations)
      .overrideProvider(OPEN_ORGANIZATION_INVITATION_RECORD)
      .useValue(invitations)
      .overrideProvider(ORGANIZATION_INVITATION_REVOCATION_RECORD)
      .useValue(invitations)
      .overrideProvider(ORGANIZATION_MEMBERSHIP)
      .useValue(membership)
      .overrideProvider(EMAIL_SENDER)
      .useValue(emailSender)
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(rateLimiter)
      .overrideProvider(IDEMPOTENCY_SERVICE)
      .useValue(idempotency);

    applyTestAuthModuleOverrides(moduleBuilder, { authMocks });
    const moduleRef = await moduleBuilder.compile();
    app = await initOrganizationTestApp(moduleRef, { requestId: REQUEST_ID });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    callerRole = 'owner';
    callerStatus = 'active';
    callerMembershipExists = true;
    organizationStatus = 'active';
    jest.clearAllMocks();
    rateLimiter.allowed = true;
    verifiedTokens = [];
    invitations.createInvitation.mockResolvedValue({
      kind: 'created',
    });
    invitations.listOpenInvitations.mockResolvedValue([]);
    invitations.revokeInvitation.mockResolvedValue({ kind: 'closed' });
    idempotency.execute.mockImplementation(
      async <T>(
        input: IdempotencyExecutionInput,
        work: IdempotencyWork<T>,
        _decodeReplay: IdempotencyReplayDecoder<T>,
      ) => ({
        result: await work({
          signal: input.signal,
          deadlineAt: input.deadlineAt,
        }),
        replay: false,
      }),
    );
  });

  function invite(
    payload: object = { email: 'invitee@example.com', role: 'member' },
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = INVITE_URL,
  ) {
    return app.inject({ method: 'POST', url, headers, payload });
  }

  function list(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = INVITE_URL,
  ) {
    return app.inject({ method: 'GET', url, headers });
  }

  function revoke(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = REVOKE_URL,
  ) {
    return app.inject({ method: 'DELETE', url, headers });
  }

  function createInvitationCall(): CreateOrganizationInvitationInput {
    const call = invitations.createInvitation.mock.calls[0];
    if (call === undefined) {
      throw new Error('createInvitation was not called');
    }
    return call[0];
  }

  it('creates a pending invitation for an owner and never returns the raw token', async () => {
    const response = await invite();

    expect(response.statusCode).toBe(201);
    const body = createdInvitationBody(response);
    expect(body.data.invitation_id).toMatch(/^oiv_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(body.data.expires_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(body).toEqual({
      data: {
        invitation_id: body.data.invitation_id,
        organization_id: ORGANIZATION_ID,
        email: 'invitee@example.com',
        role: 'member',
        status: 'pending',
        expires_at: body.data.expires_at,
        email_delivery_status: 'queued',
      },
      meta: { request_id: REQUEST_ID },
    });
    expect(response.body).not.toContain('token');
  });

  it('returns the generic rate-limited error without creating or sending an invitation', async () => {
    rateLimiter.allowed = false;

    const response = await invite();

    expect(response.statusCode).toBe(429);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
        retry_after_ms: 12_345,
      },
    });
    expect(response.body).not.toContain('invitee@example.com');
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('passes a canonical management scope and normalized payload to idempotency', async () => {
    await invite(
      { email: '  Invitee@Example.COM  ', role: 'member' },
      {
        authorization: 'Bearer valid.token.value',
        'idempotency-key': 'invite-1',
      },
    );

    expect(idempotency.execute.mock.calls).toContainEqual([
      expect.objectContaining({
        organizationId: ORGANIZATION_ID,
        operation: 'organizations.invitations.create',
        scope: 'management',
        actorId: USER_ID,
        idempotencyKey: 'invite-1',
        requestBody: { email: 'invitee@example.com', role: 'member' },
        responseStatus: 201,
      }),
      expect.any(Function),
      expect.any(Function),
    ]);
  });

  it('stores no recipient email in the replay snapshot (#2217)', async () => {
    let stored: unknown;
    idempotency.execute.mockImplementationOnce(
      async <T>(input: IdempotencyExecutionInput, work: IdempotencyWork<T>) => {
        const result = await work({
          signal: input.signal,
          deadlineAt: input.deadlineAt,
        });
        stored = result;
        return { result, replay: false };
      },
    );

    const response = await invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(201);
    expect(createdInvitationBody(response).data.email).toBe(
      'invitee@example.com',
    );
    expect(stored).toEqual(expect.objectContaining({ role: 'member' }));
    expect(JSON.stringify(stored)).not.toContain('invitee@example.com');
  });

  it('replays a snapshot without an email from the normalized request (#2217)', async () => {
    idempotency.execute.mockImplementationOnce(
      async (
        _input: IdempotencyExecutionInput,
        _work: IdempotencyWork<unknown>,
        decodeReplay: IdempotencyReplayDecoder<unknown>,
      ) => ({
        result: decodeReplay({
          invitationId: INVITATION_ID,
          organizationId: ORGANIZATION_ID,
          role: 'member',
          expiresAt: '2026-09-22T12:00:00.000Z',
          emailDeliveryStatus: 'queued',
        }),
        replay: true,
      }),
    );

    const response = await invite(
      { email: '  Invitee@Example.COM ', role: 'member' },
      {
        authorization: 'Bearer valid.token.value',
        'idempotency-key': 'invite-1',
      },
    );

    expect(response.statusCode).toBe(201);
    expect(response.headers['idempotent-replay']).toBe('true');
    expect(createdInvitationBody(response).data.email).toBe(
      'invitee@example.com',
    );
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('replays invitation data without invoking the invitation mutation twice', async () => {
    const replayed = {
      invitationId: INVITATION_ID,
      organizationId: ORGANIZATION_ID,
      role: 'member' as const,
      expiresAt: new Date('2026-09-22T12:00:00.000Z'),
      emailDeliveryStatus: 'queued' as const,
    };
    idempotency.execute.mockResolvedValueOnce({
      result: replayed,
      replay: true,
    });

    const response = await invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers['idempotent-replay']).toBe('true');
    expect(createdInvitationBody(response)).toEqual({
      data: {
        invitation_id: INVITATION_ID,
        organization_id: ORGANIZATION_ID,
        email: 'invitee@example.com',
        role: 'member',
        status: 'pending',
        expires_at: '2026-09-22T12:00:00.000Z',
        email_delivery_status: 'queued',
      },
      meta: { request_id: REQUEST_ID },
    });
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('replays a record completed before the outbox, which stored no delivery status', async () => {
    // ADR-0038 keeps a completed record replayable for 24 hours, and a record
    // written before this deploy carries no delivery status at all. Its stored
    // email is ignored: the response names the requested address (#2217).
    idempotency.execute.mockImplementationOnce(
      async (
        _input: IdempotencyExecutionInput,
        _work: IdempotencyWork<unknown>,
        decodeReplay: IdempotencyReplayDecoder<unknown>,
      ) => ({
        result: decodeReplay({
          invitationId: INVITATION_ID,
          organizationId: ORGANIZATION_ID,
          email: 'stored-before-2217@example.com',
          role: 'member',
          expiresAt: '2026-09-22T12:00:00.000Z',
        }),
        replay: true,
      }),
    );

    const response = await invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers['idempotent-replay']).toBe('true');
    expect(createdInvitationBody(response)).toEqual({
      data: {
        invitation_id: INVITATION_ID,
        organization_id: ORGANIZATION_ID,
        email: 'invitee@example.com',
        role: 'member',
        status: 'pending',
        expires_at: '2026-09-22T12:00:00.000Z',
        email_delivery_status: 'queued',
      },
      meta: { request_id: REQUEST_ID },
    });
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('replays a stored record that carries members a newer release added', async () => {
    // A rollback can leave a record written by the release it rolled back
    // from; its extra members are ignored, not refused (#754).
    idempotency.execute.mockImplementationOnce(
      async (
        _input: IdempotencyExecutionInput,
        _work: IdempotencyWork<unknown>,
        decodeReplay: IdempotencyReplayDecoder<unknown>,
      ) => ({
        result: decodeReplay({
          invitationId: INVITATION_ID,
          organizationId: ORGANIZATION_ID,
          email: 'invitee@example.com',
          role: 'member',
          expiresAt: '2026-09-22T12:00:00.000Z',
          emailDeliveryStatus: 'queued',
          inviterDisplayName: 'Ada',
        }),
        replay: true,
      }),
    );

    const response = await invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers['idempotent-replay']).toBe('true');
    expect(response.body).not.toContain('inviterDisplayName');
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('still refuses a stored record that carries a status it cannot report', async () => {
    idempotency.execute.mockImplementationOnce(
      async (
        _input: IdempotencyExecutionInput,
        _work: IdempotencyWork<unknown>,
        decodeReplay: IdempotencyReplayDecoder<unknown>,
      ) => ({
        result: decodeReplay({
          invitationId: INVITATION_ID,
          organizationId: ORGANIZATION_ID,
          email: 'invitee@example.com',
          role: 'member',
          expiresAt: '2026-09-22T12:00:00.000Z',
          emailDeliveryStatus: 'delivered',
        }),
        replay: true,
      }),
    );

    const response = await invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(500);
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('rechecks current authorization before replay', async () => {
    callerStatus = 'disabled';

    const response = await invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(403);
    expect(idempotency.execute.mock.calls).toHaveLength(0);
  });

  it('persists only the token hash and hands the raw token to the outbox request', async () => {
    await invite();

    const persisted = createInvitationCall();
    expect(persisted.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted.organizationId).toBe(ORGANIZATION_ID);
    expect(persisted.invitedBy).toBe(USER_ID);
    expect(persisted.role).toBe('member');

    // The committed credential is the one a worker will email: the same raw
    // token, never a re-mint, and never persisted in the clear.
    expect(persisted.emailDelivery?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(persisted.emailDelivery?.token).not.toBe(persisted.tokenHash);
    expect(persisted.emailDelivery?.createdAt).toBe(persisted.now);
    // The provider is not called in the request path.
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('reports the request as queued on a fresh invitation', async () => {
    const response = await invite();

    expect(createdInvitationBody(response)).toMatchObject({
      data: { email_delivery_status: 'queued' },
    });
  });

  it('expires the invite token 24 hours after issuance', async () => {
    await invite();

    const persisted = createInvitationCall();
    expect(persisted.expiresAt.getTime() - persisted.now.getTime()).toBe(
      24 * 60 * 60 * 1000,
    );
  });

  it('carries the explicit organization through the request context', async () => {
    await invite();

    expect(createInvitationCall().context.organizationId).toBe(ORGANIZATION_ID);
  });

  it('normalizes the invited email before it becomes durable', async () => {
    await invite({ email: '  Invitee@Example.COM  ', role: 'member' });

    expect(createInvitationCall().email).toBe('invitee@example.com');
  });

  it.each(['owner', 'admin', 'member'] as const)(
    'lets an owner invite role %s',
    async (role) => {
      const response = await invite({ email: 'invitee@example.com', role });

      expect(response.statusCode).toBe(201);
      expect(createInvitationCall().role).toBe(role);
    },
  );

  it('lets an admin invite an ordinary member', async () => {
    callerRole = 'admin';

    const response = await invite({
      email: 'invitee@example.com',
      role: 'member',
    });

    expect(response.statusCode).toBe(201);
  });

  it('lists redacted actionable invitations for an owner', async () => {
    invitations.listOpenInvitations.mockResolvedValue([
      {
        invitationId: 'oiv_01J00000000000000000000000',
        email: 'invitee@example.com',
        role: 'admin',
        invitedByUsername: 'owner',
        createdAt: new Date('2026-09-21T11:00:00.000Z'),
        expiresAt: new Date('2026-09-22T11:00:00.000Z'),
      },
    ]);

    const response = await list();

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
    const listInput = invitations.listOpenInvitations.mock.calls[0]?.[0];
    if (listInput === undefined) throw new Error('expected an invitation read');
    expect(listInput.context.organizationId).toBe(ORGANIZATION_ID);
    expect(listInput.userId).toBe(USER_ID);
    expect(listInput.organizationId).toBe(ORGANIZATION_ID);
    expect(listInput.now).toBeInstanceOf(Date);
  });

  it('lists the same invitation metadata for an admin', async () => {
    callerRole = 'admin';
    invitations.listOpenInvitations.mockResolvedValue([
      {
        invitationId: 'oiv_01J00000000000000000000000',
        email: 'invitee@example.com',
        role: 'member',
        invitedByUsername: 'owner',
        createdAt: new Date('2026-09-21T11:00:00.000Z'),
        expiresAt: new Date('2026-09-22T11:00:00.000Z'),
      },
    ]);

    const response = await list();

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
    const response = await list();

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

    invitations.listOpenInvitations.mockResolvedValue([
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

    const response = await list(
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

    const listInput = invitations.listOpenInvitations.mock.calls[0]?.[0];
    expect(listInput?.limit).toBe(3);
    expect(listInput?.after).toEqual({
      createdAt: new Date('2026-09-21T13:00:00.000Z'),
      id: 'oiv_01J00000000000000000000000',
    });
  });

  it('rejects an invalid limit with 400 INVALID_REQUEST', async () => {
    const response = await list(
      { authorization: 'Bearer valid.token.value' },
      `${INVITE_URL}?limit=0`,
    );

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it('rejects an invalid cursor with 400 INVALID_REQUEST', async () => {
    const response = await list(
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

    const response = await list(
      { authorization: 'Bearer valid.token.value' },
      `${INVITE_URL}?cursor=${cursor}`,
    );

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it('returns bodyless 204 when an owner revokes an invitation', async () => {
    const response = await revoke();

    expect(response.statusCode).toBe(204);
    expect(response.payload).toBe('');
    const revokeInput = invitations.revokeInvitation.mock.calls[0]?.[0];
    if (revokeInput === undefined)
      throw new Error('expected an invitation revocation');
    expect(revokeInput.context.organizationId).toBe(ORGANIZATION_ID);
    expect(revokeInput.actorUserId).toBe(USER_ID);
    expect(revokeInput.organizationId).toBe(ORGANIZATION_ID);
    expect(revokeInput.invitationId).toBe(INVITATION_ID);
    expect(revokeInput.now).toBeInstanceOf(Date);
  });

  it('keeps revocation available to an admin', async () => {
    callerRole = 'admin';

    const response = await revoke();

    expect(response.statusCode).toBe(204);
  });

  it.each<[string, CallerOverride]>([
    ['a non-member', { membershipExists: false }],
    ['a disabled membership', { status: 'disabled' as const }],
    ['a suspended organization', { organization: 'suspended' as const }],
  ])(
    'denies revocation for %s before reading the invitation',
    async (_label, override) => {
      callerRole = override.role ?? callerRole;
      callerMembershipExists =
        override.membershipExists ?? callerMembershipExists;
      callerStatus = override.status ?? callerStatus;
      organizationStatus = override.organization ?? organizationStatus;

      const response = await revoke();

      expect(response.statusCode).toBe(403);
      expectError(response, {
        code: 'FORBIDDEN',
        message: 'Organization invitation revocation is forbidden',
      });
      expect(invitations.revokeInvitation.mock.calls).toHaveLength(0);
    },
  );

  it('returns the safe policy denial when a member target is refused', async () => {
    callerRole = 'member';
    invitations.revokeInvitation.mockRejectedValue(
      new AppError({
        code: 'FORBIDDEN',
        message: 'Organization invitation revocation is forbidden',
        retryable: false,
      }),
    );

    const response = await revoke();

    expect(response.statusCode).toBe(403);
    expectErrorCode(response, 'FORBIDDEN');
    expect(invitations.revokeInvitation.mock.calls).toHaveLength(1);
  });

  it('rejects missing or invalid Bearer credentials before revocation', async () => {
    const missing = await revoke({});
    const invalid = await revoke({ authorization: 'Bearer nope' });

    expect(missing.statusCode).toBe(401);
    expect(invalid.statusCode).toBe(401);
    expect(invitations.revokeInvitation.mock.calls).toHaveLength(0);
  });

  it('maps an unknown invitation to not found', async () => {
    invitations.revokeInvitation.mockResolvedValue({ kind: 'not_found' });

    const response = await revoke();

    expect(response.statusCode).toBe(404);
    expectErrorCode(response, 'NOT_FOUND');
  });

  it.each<[string, CallerOverride]>([
    ['a member', { role: 'member' as const }],
    ['a non-member', { membershipExists: false }],
    ['a disabled membership', { status: 'disabled' as const }],
    ['a suspended organization', { organization: 'suspended' as const }],
  ])('denies %s without reading invitations', async (_label, override) => {
    callerRole = override.role ?? callerRole;
    callerMembershipExists =
      override.membershipExists ?? callerMembershipExists;
    callerStatus = override.status ?? callerStatus;
    organizationStatus = override.organization ?? organizationStatus;

    const response = await list();

    expect(response.statusCode).toBe(403);
    expectError(response, {
      code: 'FORBIDDEN',
      message: 'Organization invitation access is forbidden',
    });
    expect(invitations.listOpenInvitations.mock.calls).toHaveLength(0);
  });

  it('rejects missing or invalid Bearer credentials before reading invitations', async () => {
    const missing = await list({});
    const invalid = await list({ authorization: 'Bearer nope' });

    expect(missing.statusCode).toBe(401);
    expect(invalid.statusCode).toBe(401);
    expect(invitations.listOpenInvitations.mock.calls).toHaveLength(0);
  });

  it('fails safely when the invitation projection cannot be read', async () => {
    invitations.listOpenInvitations.mockRejectedValue(
      new Error('database unavailable'),
    );

    const response = await list();

    expect(response.statusCode).toBe(500);
    expectErrorCode(response, 'INTERNAL_ERROR');
    expect(response.payload).not.toContain('database unavailable');
  });

  it.each(['owner', 'admin'] as const)(
    'forbids an admin from inviting role %s',
    async (role) => {
      callerRole = 'admin';

      const response = await invite({ email: 'invitee@example.com', role });

      expect(response.statusCode).toBe(403);
      expectError(response, {
        code: 'FORBIDDEN',
        message: 'Organization admins can only invite members',
      });
      expect(invitations.createInvitation.mock.calls).toHaveLength(0);
      expect(emailSender.send.mock.calls).toHaveLength(0);
    },
  );

  it.each<[string, CallerOverride]>([
    ['a member', { role: 'member' as const }],
    ['a non-member', { membershipExists: false }],
    ['a disabled membership', { status: 'disabled' as const }],
    ['a suspended organization', { organization: 'suspended' as const }],
  ])('gives %s the same invite denial', async (_label, override) => {
    callerRole = override.role ?? callerRole;
    callerMembershipExists =
      override.membershipExists ?? callerMembershipExists;
    callerStatus = override.status ?? callerStatus;
    organizationStatus = override.organization ?? organizationStatus;

    const response = await invite();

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
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('rejects a missing Bearer credential', async () => {
    const response = await invite(
      { email: 'invitee@example.com', role: 'member' },
      {},
    );

    expect(response.statusCode).toBe(401);
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('rejects an invalid Bearer credential', async () => {
    const response = await invite(
      { email: 'invitee@example.com', role: 'member' },
      { authorization: 'Bearer nope' },
    );

    expect(response.statusCode).toBe(401);
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('reports a conflict when the email already holds an active membership', async () => {
    invitations.createInvitation.mockResolvedValue({ kind: 'member_exists' });

    const response = await invite();

    expect(response.statusCode).toBe(409);
    expectErrorCode(response, 'ORGANIZATION_MEMBER_EXISTS');
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('keeps the conflict outcome unreachable without invite authority', async () => {
    callerRole = 'member';
    invitations.createInvitation.mockResolvedValue({ kind: 'member_exists' });

    const response = await invite();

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
      const response = await invite(payload);

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
      expect(invitations.createInvitation.mock.calls).toHaveLength(0);
      expect(emailSender.send.mock.calls).toHaveLength(0);
    },
  );

  it('rejects an invalid payload before the invited email is looked up', async () => {
    callerRole = 'admin';

    const response = await invite({ email: 'not-an-email', role: 'member' });

    expect(response.statusCode).toBe(400);
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('surfaces a commit failure without leaking the credential', async () => {
    invitations.createInvitation.mockRejectedValue(
      new Error('outbox store unavailable'),
    );

    const response = await invite();

    expect(response.statusCode).toBe(500);
    expectErrorCode(response, 'INTERNAL_ERROR');
    expect(response.payload).not.toContain('outbox store unavailable');
    expect(emailSender.send.mock.calls).toHaveLength(0);
  });

  it('supersedes the open token when the caller retries', async () => {
    const first = await invite();
    const second = await invite();

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);

    const firstCall = invitations.createInvitation.mock.calls[0]?.[0];
    const retry = invitations.createInvitation.mock.calls[1]?.[0];
    expect(retry?.tokenHash).not.toBe(firstCall?.tokenHash);
    expect(retry?.email).toBe(firstCall?.email);
  });

  it('normalizes a differently-cased resend onto the same durable email', async () => {
    await invite({ email: 'invitee@example.com', role: 'member' });
    await invite({ email: 'INVITEE@Example.com', role: 'member' });

    const [first, second] = invitations.createInvitation.mock.calls;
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
      await invite();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }

    const rawToken = createInvitationCall().emailDelivery?.token;
    expect(rawToken).toBeDefined();
    expect(written.join('')).not.toContain(rawToken);
  });

  it('keeps the conflict outcome unreachable for a non-member', async () => {
    callerMembershipExists = false;
    invitations.createInvitation.mockResolvedValue({ kind: 'member_exists' });

    const response = await invite();

    expect(response.statusCode).toBe(403);
    expectErrorCode(response, 'FORBIDDEN');
    expect(invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('leaves User Access JWT issuance untouched', async () => {
    const response = await invite();

    expect(response.statusCode).toBe(201);
    // Inviting authorizes against durable membership; it never mints, rotates,
    // or re-scopes the caller's own credential.
    expect(tokenIssuer.issue.mock.calls).toHaveLength(0);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.body).not.toContain('access_token');
    expect(verifiedTokens).toEqual(['valid.token.value']);
  });
});
