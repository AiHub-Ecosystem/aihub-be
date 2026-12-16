import {
  WritingUserIdentityHarness,
  gradePayload,
} from '../../../../../test/support/writing/writing-user-identity.controller.spec-support';

describe('Signed User Assertion failure budget over HTTP', () => {
  const harness = new WritingUserIdentityHarness();

  beforeAll(() => harness.init());
  afterAll(() => harness.close());
  beforeEach(() => harness.reset());

  function submit(assertion: string) {
    return harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders(assertion),
      payload: gradePayload,
    });
  }

  it('bounds verification work beyond the allowance for every invalid assertion kind', async () => {
    harness.rateLimitRpm = 3;
    // A valid kid with an invalid signature: keep header and claims, break the signature.
    const signed = await harness.assertion({ jti: 'bad-signature' });
    const segments = signed.split('.');
    const badSignature = `${segments[0]}.${segments[1]}.${'A'.repeat(segments[2]?.length ?? 0)}`;
    const invalids = [
      'not-a-jwt',
      await harness.assertion({ kid: 'unknown-kid' }),
      badSignature,
    ];

    for (const invalid of invalids) {
      const response = await submit(invalid);
      expect(response.statusCode).toBe(401);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'INVALID_USER_IDENTITY' },
      });
    }
    expect(harness.failureBudgetState.get('ak_backend')).toBe(3);
    const resolutionsAtAllowance = harness.jwksResolutions;

    // Malformed, unknown-kid and bad-signature assertions now all hit the
    // spent budget before any JWKS or cryptographic work.
    for (const invalid of invalids) {
      const response = await submit(invalid);
      expect(response.statusCode).toBe(429);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'RATE_LIMITED', retryable: true },
      });
    }
    expect(harness.jwksResolutions).toBe(resolutionsAtAllowance);
  });

  it('keeps a valid assertion usable and returns its unit', async () => {
    harness.rateLimitRpm = 2;

    const response = await submit(await harness.assertion({ jti: 'valid-1' }));

    expect(response.statusCode).toBe(200);
    expect(harness.capturedContext).toMatchObject({ userId: 'user_123' });
    expect(harness.failureBudgetState.get('ak_backend')).toBe(0);
  });

  it('refuses an invalid assertion before admission, replay and dispatch', async () => {
    harness.rateLimitRpm = 1;
    const expired = await harness.assertion({
      jti: 'spent',
      expiration: Math.floor(Date.now() / 1_000) - 61,
    });
    await submit(expired);

    const response = await submit(
      await harness.assertion({
        jti: 'blocked',
        expiration: Math.floor(Date.now() / 1_000) - 61,
      }),
    );

    expect(response.statusCode).toBe(429);
    expect(harness.capturedContext).toBeUndefined();
    expect(harness.admissions).toBe(0);
    expect(harness.concurrencyPermits).toBe(0);
    expect(harness.replayMarker.reserve).not.toHaveBeenCalled();
  });

  it('bounds concurrent failures to the allowance instead of admitting them all', async () => {
    harness.rateLimitRpm = 2;
    const signed = await harness.assertion({ jti: 'concurrent' });
    const segments = signed.split('.');
    const badSignature = `${segments[0]}.${segments[1]}.${'A'.repeat(segments[2]?.length ?? 0)}`;

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => submit(badSignature)),
    );

    expect(
      responses.filter(({ statusCode }) => statusCode === 401),
    ).toHaveLength(2);
    expect(
      responses.filter(({ statusCode }) => statusCode === 429),
    ).toHaveLength(6);
    // Two admitted verifications, each at most one initial load plus one
    // rotation reload; the six refused ones resolve no keys at all.
    expect(harness.jwksResolutions).toBeLessThanOrEqual(4);
  });

  it('fails closed when the shared budget is unavailable', async () => {
    harness.failureBudgetUnavailable = true;

    const response = await submit(await harness.assertion());

    expect(response.statusCode).toBe(503);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'IDENTITY_PROVIDER_UNAVAILABLE', retryable: true },
    });
    expect(harness.capturedContext).toBeUndefined();
  });
});
