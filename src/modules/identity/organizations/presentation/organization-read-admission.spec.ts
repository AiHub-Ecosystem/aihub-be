import {
  APPLICATION_TIER,
  CALLER_KINDS,
  EXPECTED,
  OrganizationReadAdmissionHarness,
  PUBLISHED_REFUSALS,
  REQUEST_ID,
  arrangeCaller,
} from '../../../../../test/support/identity/organization-read-admission.spec-support';

describe('Organization read admission through the public route', () => {
  const harness = new OrganizationReadAdmissionHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it.each(
    APPLICATION_TIER.flatMap((surface) =>
      CALLER_KINDS.map((kind) => [surface, kind] as const),
    ),
  )('%s answers %s the same way on every caller', async (surface, kind) => {
    harness.caller = arrangeCaller(kind);

    const response = await harness.read(surface);
    const expectedRead = EXPECTED[surface][kind] === 'read';
    const responseBody: unknown = response.json();

    // One literal per surface for every refusal, so no two refusals on the
    // same surface can differ by status, code, or message.
    const expected = expectedRead
      ? 200
      : {
          status: 403,
          body: {
            error: {
              code: 'FORBIDDEN',
              message: PUBLISHED_REFUSALS[surface],
              request_id: REQUEST_ID,
              retryable: false,
            },
          },
        };
    expect(
      expectedRead
        ? response.statusCode
        : { status: response.statusCode, body: responseBody },
    ).toEqual(expected);
  });

  it.each(['missing-prefix', 'org_', 'org_bad.dot'])(
    'rejects malformed Organization ID %s before admission or reads',
    async (organizationId) => {
      const response = await harness.read('open_invitations', organizationId);

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
      expect(harness.membership.resolveMembership.mock.calls).toHaveLength(0);
      expect(harness.invitations.listOpenInvitations.mock.calls).toHaveLength(
        0,
      );
    },
  );

  it.each([
    ['slug', 'org_acme'],
    ['numeric', 'org_1'],
    ['ULID', 'org_01J00000000000000000000001'],
    ['hyphenated', 'org_private-marker'],
  ])('accepts the existing %s Organization ID format', async (_kind, id) => {
    const response = await harness.read('open_invitations', id);

    expect(response.statusCode).toBe(200);
    expect(harness.membership.resolveMembership.mock.calls).toContainEqual([
      expect.objectContaining({ organizationId: id }),
    ]);
  });

  it.each([
    ['unknown', 'org_unknown'],
    ['foreign', 'org_other'],
  ])(
    'keeps a well-formed %s Organization ID on the safe denial path',
    async (_kind, id) => {
      harness.caller = arrangeCaller('a caller outside the Organization');

      const response = await harness.read('open_invitations', id);

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: {
          code: 'FORBIDDEN',
          message: PUBLISHED_REFUSALS.open_invitations,
        },
      });
      expect(harness.membership.resolveMembership.mock.calls).toContainEqual([
        expect.objectContaining({ organizationId: id }),
      ]);
      expect(harness.invitations.listOpenInvitations.mock.calls).toHaveLength(
        0,
      );
    },
  );
});
