import {
  InviteIdempotencyHarness,
  storeUnavailable,
} from '../../../../../../test/support/identity/invite-organization-member.idempotency.spec-support';

describe('organization invitation management idempotency seam', () => {
  const harness = new InviteIdempotencyHarness();

  beforeEach(() => harness.reset());
  it('allows one concurrent claimant and conflicts the other safely', async () => {
    const results = await Promise.allSettled([
      harness.execute({ idempotencyKey: 'invite-1', requestId: 'req_1' }),
      harness.execute({ idempotencyKey: 'invite-1', requestId: 'req_2' }),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({
      status: 'rejected',
      reason: { code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409 },
    });
    expect(harness.issuedTokenCount).toBe(1);
    expect(harness.invitationCreateInputs).toHaveLength(1);
  });

  it('fails closed when reservation storage is unavailable', async () => {
    harness.repository.failReserve = true;

    await expect(
      harness.execute({ idempotencyKey: 'invite-1' }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', httpStatus: 500 });
    expect(harness.issuedTokenCount).toBe(0);
    expect(harness.invitationCreateInputs).toHaveLength(0);
  });

  it('keeps completion uncertainty pending so a retry cannot duplicate the invitation', async () => {
    harness.repository.failComplete = true;

    await expect(
      harness.execute({ idempotencyKey: 'invite-1' }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', httpStatus: 500 });
    harness.repository.failComplete = false;

    await expect(
      harness.execute({
        idempotencyKey: 'invite-1',
        requestId: 'req_01J00000000000000000002',
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409 });
    expect(harness.issuedTokenCount).toBe(1);
    expect(harness.invitationCreateInputs).toHaveLength(1);
  });

  it('fails the whole create when the commit fails and lets the same key retry', async () => {
    harness.invitationCreateErrors.push(storeUnavailable());

    await expect(
      harness.execute({ idempotencyKey: 'invite-1' }),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    });
    await expect(
      harness.execute({
        idempotencyKey: 'invite-1',
        requestId: 'req_01J00000000000000000000003',
      }),
    ).resolves.toMatchObject({ replay: false });
    expect(harness.issuedTokenCount).toBe(2);
    expect(harness.invitationCreateInputs).toHaveLength(2);
  });

  it('consumes the email allowance when the commit fails', async () => {
    harness.invitationCreateErrors.push(
      storeUnavailable(),
      storeUnavailable(),
      storeUnavailable(),
    );

    for (const idempotencyKey of ['invite-1', 'invite-2', 'invite-3']) {
      await expect(harness.execute({ idempotencyKey })).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        httpStatus: 500,
      });
    }

    await expect(
      harness.execute({ idempotencyKey: 'invite-4' }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    expect(harness.invitationCreateInputs).toHaveLength(3);
  });
});
