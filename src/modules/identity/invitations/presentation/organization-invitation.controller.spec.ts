import {
  type IdempotencyExecutionInput,
  type IdempotencyReplayDecoder,
  type IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  INVITATION_ID,
  ORGANIZATION_ID,
  OrganizationInvitationHarness,
  REQUEST_ID,
  USER_ID,
  createdInvitationBody,
} from '../../../../../test/support/identity/organization-invitation.controller.spec-support';

describe('Organization invitation HTTP flow', () => {
  const harness = new OrganizationInvitationHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('creates a pending invitation for an owner and never returns the raw token', async () => {
    const response = await harness.invite();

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
    harness.rateLimiter.allowed = false;

    const response = await harness.invite();

    expect(response.statusCode).toBe(429);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
        retry_after_ms: 12_345,
      },
    });
    expect(response.body).not.toContain('invitee@example.com');
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(harness.emailSender.send.mock.calls).toHaveLength(0);
  });

  it('passes a canonical management scope and normalized payload to idempotency', async () => {
    await harness.invite(
      { email: '  Invitee@Example.COM  ', role: 'member' },
      {
        authorization: 'Bearer valid.token.value',
        'idempotency-key': 'invite-1',
      },
    );

    expect(harness.idempotency.execute.mock.calls).toContainEqual([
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
    harness.idempotency.execute.mockImplementationOnce(
      async <T>(input: IdempotencyExecutionInput, work: IdempotencyWork<T>) => {
        const result = await work({
          signal: input.signal,
          deadlineAt: input.deadlineAt,
        });
        stored = result;
        return { result, replay: false };
      },
    );

    const response = await harness.invite(undefined, {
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
    harness.idempotency.execute.mockImplementationOnce(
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

    const response = await harness.invite(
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
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(harness.emailSender.send.mock.calls).toHaveLength(0);
  });

  async function inviteWithKeyAndExpectReplay(): Promise<void> {
    const response = await harness.invite(undefined, {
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
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
    expect(harness.emailSender.send.mock.calls).toHaveLength(0);
  }

  it('replays invitation data without invoking the invitation mutation twice', async () => {
    const replayed = {
      invitationId: INVITATION_ID,
      organizationId: ORGANIZATION_ID,
      role: 'member' as const,
      expiresAt: new Date('2026-09-22T12:00:00.000Z'),
      emailDeliveryStatus: 'queued' as const,
    };
    harness.idempotency.execute.mockResolvedValueOnce({
      result: replayed,
      replay: true,
    });

    await inviteWithKeyAndExpectReplay();
  });

  it('replays a record completed before the outbox, which stored no delivery status', async () => {
    // ADR-0038 keeps a completed record replayable for 24 hours, and a record
    // written before this deploy carries no delivery status at all. Its stored
    // email is ignored: the response names the requested address (#2217).
    harness.idempotency.execute.mockImplementationOnce(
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

    await inviteWithKeyAndExpectReplay();
  });

  it('replays a stored record that carries members a newer release added', async () => {
    // A rollback can leave a record written by the release it rolled back
    // from; its extra members are ignored, not refused (#754).
    harness.idempotency.execute.mockImplementationOnce(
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

    const response = await harness.invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers['idempotent-replay']).toBe('true');
    expect(response.body).not.toContain('inviterDisplayName');
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('still refuses a stored record that carries a status it cannot report', async () => {
    harness.idempotency.execute.mockImplementationOnce(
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

    const response = await harness.invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(500);
    expect(harness.invitations.createInvitation.mock.calls).toHaveLength(0);
  });

  it('rechecks current authorization before replay', async () => {
    harness.callerStatus = 'disabled';

    const response = await harness.invite(undefined, {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'invite-1',
    });

    expect(response.statusCode).toBe(403);
    expect(harness.idempotency.execute.mock.calls).toHaveLength(0);
  });

  it('persists only the token hash and hands the raw token to the outbox request', async () => {
    await harness.invite();

    const persisted = harness.createInvitationCall();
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
    expect(harness.emailSender.send.mock.calls).toHaveLength(0);
  });

  it('reports the request as queued on a fresh invitation', async () => {
    const response = await harness.invite();

    expect(createdInvitationBody(response)).toMatchObject({
      data: { email_delivery_status: 'queued' },
    });
  });

  it('expires the invite token 24 hours after issuance', async () => {
    await harness.invite();

    const persisted = harness.createInvitationCall();
    expect(persisted.expiresAt.getTime() - persisted.now.getTime()).toBe(
      24 * 60 * 60 * 1000,
    );
  });

  it('carries the explicit organization through the request context', async () => {
    await harness.invite();

    expect(harness.createInvitationCall().context.organizationId).toBe(
      ORGANIZATION_ID,
    );
  });

  it('normalizes the invited email before it becomes durable', async () => {
    await harness.invite({ email: '  Invitee@Example.COM  ', role: 'member' });

    expect(harness.createInvitationCall().email).toBe('invitee@example.com');
  });

  it.each(['owner', 'admin', 'member'] as const)(
    'lets an owner invite role %s',
    async (role) => {
      const response = await harness.invite({
        email: 'invitee@example.com',
        role,
      });

      expect(response.statusCode).toBe(201);
      expect(harness.createInvitationCall().role).toBe(role);
    },
  );
});
