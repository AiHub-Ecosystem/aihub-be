import {
  MUTATION_URL,
  ORGANIZATION_ID,
  OrganizationMembershipHarness,
  USER_ID,
  mutationBody,
} from '../../../../../test/support/identity/organization-membership.controller.spec-support';

describe('Organization membership HTTP flow', () => {
  const harness = new OrganizationMembershipHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('changes a member role through the Bearer management boundary', async () => {
    const response = await harness.mutationRequest('PATCH', MUTATION_URL, {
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
    const changeCall = harness.mutation.changeRole.mock.calls[0]?.[0];
    expect(changeCall?.userId).toBe(USER_ID);
    expect(changeCall?.organizationId).toBe(ORGANIZATION_ID);
    expect(changeCall?.username).toBe('bob');
    expect(changeCall?.role).toBe('admin');
    expect(changeCall?.context.organizationId).toBe(ORGANIZATION_ID);
  });

  it('surfaces the disabled member’s handled API keys for review', async () => {
    harness.mutation.disable.mockImplementationOnce(async (input) => ({
      organizationId: input.organizationId,
      username: input.username,
      role: 'member' as const,
      status: 'disabled' as const,
      handledApiKeys: [
        { id: 'key_1', name: 'CI key', keyPrefix: 'ak_live_01' },
      ],
    }));

    const response = await harness.mutationRequest('DELETE');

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
    const response = await harness.mutationRequest('DELETE');

    expect(response.statusCode).toBe(200);
    expect(mutationBody(response).data).toEqual({
      organization_id: ORGANIZATION_ID,
      username: 'bob',
      role: 'member',
      status: 'disabled',
    });
    expect(harness.mutation.disable.mock.calls).toContainEqual([
      expect.objectContaining({
        userId: USER_ID,
        organizationId: ORGANIZATION_ID,
        username: 'bob',
      }),
    ]);
  });

  it('transfers ownership through the dedicated command without a request body', async () => {
    const response = await harness.mutationRequest(
      'POST',
      `${MUTATION_URL}/transfer`,
    );

    expect(response.statusCode).toBe(200);
    expect(mutationBody(response).data).toEqual({
      organization_id: ORGANIZATION_ID,
      username: 'bob',
      role: 'owner',
      status: 'active',
    });
    expect(harness.mutation.transfer.mock.calls).toContainEqual([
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
    const response = await harness.mutationRequest(
      'PATCH',
      MUTATION_URL,
      payload,
    );

    expect(response.statusCode).toBe(400);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(harness.mutation.changeRole.mock.calls).toHaveLength(0);
  });

  it('rejects a transfer request body before calling the mutation port', async () => {
    const response = await harness.mutationRequest(
      'POST',
      `${MUTATION_URL}/transfer`,
      {
        role: 'owner',
      },
    );

    expect(response.statusCode).toBe(400);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(harness.mutation.transfer.mock.calls).toHaveLength(0);
  });

  it('requires Bearer authentication before reaching membership mutations', async () => {
    const response = await harness.mutationRequest(
      'DELETE',
      MUTATION_URL,
      undefined,
      {},
    );

    expect(response.statusCode).toBe(401);
    expect(harness.mutation.disable.mock.calls).toHaveLength(0);
  });
});
