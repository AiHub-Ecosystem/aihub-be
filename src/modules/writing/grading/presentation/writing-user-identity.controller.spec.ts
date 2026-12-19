import {
  WritingUserIdentityHarness,
  gradePayload,
} from '../../../../../test/support/writing/writing-user-identity.controller.spec-support';

describe('Writing user identity HTTP flow', () => {
  const harness = new WritingUserIdentityHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('returns an AIHUB-generated ID that is stable across retries of a submission', async () => {
    harness.environment = 'production';
    harness.identityConfigMissing = true;
    const send = (key: string) =>
      harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: { ...harness.apiKeyHeaders(), 'idempotency-key': key },
        payload: gradePayload,
      });

    const first = await send('submission-1');
    expect(first.statusCode).toBe(200);
    const issued = first.headers['x-user-identity'];
    expect(issued).toEqual(expect.stringMatching(/^guest_/u));
    expect(harness.capturedContext?.userId).toBe(issued);

    const retry = await send('submission-1');
    expect(retry.statusCode).toBe(200);
    expect(retry.headers['x-user-identity']).toBe(issued);
    expect(harness.capturedContext?.userId).toBe(issued);

    const next = await send('submission-2');
    expect(next.statusCode).toBe(200);
    expect(next.headers['x-user-identity']).not.toBe(issued);
  });

  it('refuses a zero-quota Production Organization with PRODUCTION_ACCESS_REQUIRED and no dispatch', async () => {
    harness.environment = 'production';
    harness.identityConfigMissing = true;
    harness.monthlyRequestQuota = 0;
    harness.hardStopOnQuota = true;

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { ...harness.apiKeyHeaders(), 'idempotency-key': 'no-access-1' },
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'PRODUCTION_ACCESS_REQUIRED' },
    });
    expect(harness.admissions).toBe(0);
    expect(harness.concurrencyPermits).toBe(0);
    expect(harness.capturedContext).toBeUndefined();
  });

  it('still requires an assertion in production when verification is active', async () => {
    harness.environment = 'production';
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders(),
      payload: gradePayload,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'USER_IDENTITY_REQUIRED' },
    });
    expect(harness.capturedContext).toBeUndefined();
  });

  it('rejects missing Task 1 and Task 2 user identities before dispatch', async () => {
    for (const url of [
      '/v1/ielts/writing/task1/grade',
      '/v1/ielts/writing/task2/grade',
    ]) {
      const response = await harness.app.inject({
        method: 'POST',
        url,
        headers: harness.apiKeyHeaders(),
        payload: gradePayload,
      });

      expect(response.statusCode).toBe(401);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'USER_IDENTITY_REQUIRED',
          message: 'User identity is required in X-User-Identity',
        },
      });
      expect(harness.capturedContext).toBeUndefined();
    }
  });

  it('treats the retired X-User-Assertion header as a missing user identity', async () => {
    const signed = await harness.assertion();
    const { 'x-user-identity': _unused, ...headers } =
      harness.apiKeyHeaders(signed);

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: { ...headers, 'x-user-assertion': signed },
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'USER_IDENTITY_REQUIRED' },
    });
    expect(response.payload).not.toContain(signed);
    expect(harness.capturedContext).toBeUndefined();
  });

  it.each(['student_456', 'a.b+c@example.com', 'Student@Example.COM'])(
    'grades with Declared User ID %s when the Organization has no identity configuration',
    async (declaredUserId) => {
      harness.identityConfigMissing = true;

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: harness.apiKeyHeaders(declaredUserId),
        payload: gradePayload,
      });

      expect(response.statusCode).toBe(200);
      expect(harness.capturedContext).toMatchObject({
        organizationId: 'org_acme',
        userId: declaredUserId,
      });
    },
  );

  it.each([
    ['an internal space', 'student 456'],
    ['a non-ASCII character', 'học_viên_1'],
    ['257 characters', 'x'.repeat(257)],
  ])(
    'rejects a Declared User ID with %s before dispatch',
    async (_name, declaredUserId) => {
      harness.identityConfigMissing = true;

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/writing/task1/grade',
        headers: harness.apiKeyHeaders(declaredUserId),
        payload: gradePayload,
      });

      expect(response.statusCode).toBe(401);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'INVALID_USER_IDENTITY',
          message:
            'User identity must be 1-256 visible ASCII characters with no spaces',
        },
      });
      expect(harness.capturedContext).toBeUndefined();
    },
  );

  it('rejects a Signed User Assertion sent by an Organization in declared mode', async () => {
    const signed = await harness.assertion();
    // The rejection comes from the 256-character End-User ID rule, not from
    // recognising a JWT, so the fixture must stay longer than that.
    expect(signed.length).toBeGreaterThan(256);
    harness.identityConfigMissing = true;

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders(signed),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'INVALID_USER_IDENTITY',
        message:
          'User identity must be 1-256 visible ASCII characters with no spaces',
      },
    });
    expect(response.payload).not.toContain(signed);
    expect(response.payload).not.toContain('test-api-key');
    expect(response.payload).not.toContain(harness.identityConfig.issuer);
    expect(harness.capturedContext).toBeUndefined();
  });
});
