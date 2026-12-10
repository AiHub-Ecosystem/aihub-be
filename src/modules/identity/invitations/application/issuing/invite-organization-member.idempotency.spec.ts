import {
  InviteIdempotencyHarness,
  ORGANIZATION_ID,
  OTHER_ORGANIZATION_ID,
  OTHER_USER_ID,
  refuseBacklogged,
} from '../../../../../../test/support/identity/invite-organization-member.idempotency.spec-support';

describe('organization invitation management idempotency seam', () => {
  const harness = new InviteIdempotencyHarness();

  beforeEach(() => harness.reset());
  it('replays the original invitation without a second token or email', async () => {
    const first = await harness.execute({ idempotencyKey: 'invite-1' });
    const replay = await harness.execute({
      idempotencyKey: 'invite-1',
      requestId: 'req_01J00000000000000000000001',
      email: ' INVITEE@example.com ',
    });

    expect(first.replay).toBe(false);
    expect(replay).toEqual({ result: first.result, replay: true });
    expect(harness.issuedTokenCount).toBe(1);
    expect(harness.invitationCreateInputs).toHaveLength(1);
  });

  it.each([
    'organization_invitation_user',
    'organization_invitation_organization',
    'organization_invitation_email',
  ] as const)(
    'rejects before mutation when the %s limit is exceeded',
    async (scope) => {
      harness.rateLimiter.rejectScope = scope;

      await expect(
        harness.execute({ idempotencyKey: 'invite-1' }),
      ).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        httpStatus: 429,
        retryAfterMs: 12_345,
      });

      expect(harness.issuedTokenCount).toBe(0);
      expect(harness.invitationCreateInputs).toHaveLength(0);
    },
  );

  it('lets another Organization invite an address after this Organization reaches its limit', async () => {
    for (const idempotencyKey of ['org-a-1', 'org-a-2', 'org-a-3']) {
      await harness.execute({ idempotencyKey });
    }

    await expect(
      harness.execute({ idempotencyKey: 'org-a-4' }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
    });
    await harness.execute({
      idempotencyKey: 'org-b-1',
      organizationId: OTHER_ORGANIZATION_ID,
      userId: OTHER_USER_ID,
    });

    expect(
      harness.rateLimiter.counts.get(
        `organization_invitation_email:["${ORGANIZATION_ID}","invitee@example.com"]`,
      ),
    ).toBe(4);
    expect(
      harness.rateLimiter.counts.get(
        `organization_invitation_email:["${OTHER_ORGANIZATION_ID}","invitee@example.com"]`,
      ),
    ).toBe(1);
    expect(harness.invitationCreateInputs).toHaveLength(4);
  });

  it('rejects a different role with the same scoped key', async () => {
    await harness.execute({ idempotencyKey: 'invite-1' });

    await expect(
      harness.execute({ idempotencyKey: 'invite-1', role: 'admin' }),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      httpStatus: 409,
    });
    expect(harness.issuedTokenCount).toBe(1);
    expect(harness.invitationCreateInputs).toHaveLength(1);
  });

  it('keeps the same key independent across callers and Organizations', async () => {
    await harness.execute({ idempotencyKey: 'invite-1' });
    await harness.execute({
      idempotencyKey: 'invite-1',
      userId: OTHER_USER_ID,
    });
    await harness.execute({
      idempotencyKey: 'invite-1',
      organizationId: OTHER_ORGANIZATION_ID,
    });

    expect(harness.issuedTokenCount).toBe(3);
    expect(harness.invitationCreateInputs).toHaveLength(3);
  });

  it('refuses when the email outbox is backlogged, before spending an allowance or writing', async () => {
    harness.admitEmail = refuseBacklogged;

    await expect(harness.execute({})).rejects.toMatchObject({
      code: 'EMAIL_DELIVERY_BACKLOGGED',
      retryAfterMs: 60_000,
    });

    expect(harness.rateLimiter.counts.size).toBe(0);
    expect(harness.issuedTokenCount).toBe(0);
    expect(harness.invitationCreateInputs).toEqual([]);
  });

  it('lets the same Idempotency-Key retry once the outbox has recovered', async () => {
    harness.admitEmail = refuseBacklogged;
    await expect(
      harness.execute({ idempotencyKey: 'invite-1' }),
    ).rejects.toMatchObject({ code: 'EMAIL_DELIVERY_BACKLOGGED' });
    harness.admitEmail = async () => undefined;

    const retry = await harness.execute({ idempotencyKey: 'invite-1' });

    expect(retry.replay).toBe(false);
    expect(harness.invitationCreateInputs).toHaveLength(1);
  });

  it('lets a missing key retain the existing non-idempotent behavior', async () => {
    await harness.execute({});
    await harness.execute({});

    expect(harness.issuedTokenCount).toBe(2);
    expect(harness.invitationCreateInputs).toHaveLength(2);
  });
});
