import { createIdempotencyFingerprint } from './idempotency-fingerprint';

describe('idempotency fingerprint', () => {
  it('includes organization, operation, environment, actor, and request body in the hash', () => {
    const base = {
      organizationId: 'org_acme',
      operation: 'writing.task1.grade' as const,
      environment: 'production' as const,
      actorId: 'user_123',
      requestBody: { answer: 'hello', metadata: { level: 2 } },
    };

    expect(createIdempotencyFingerprint(base)).toBe(
      createIdempotencyFingerprint({
        ...base,
        requestBody: { metadata: { level: 2 }, answer: 'hello' },
      }),
    );
    expect(
      createIdempotencyFingerprint({ ...base, environment: 'sandbox' }),
    ).not.toBe(createIdempotencyFingerprint(base));
    expect(
      createIdempotencyFingerprint({ ...base, environment: null }),
    ).not.toBe(createIdempotencyFingerprint(base));
    expect(
      createIdempotencyFingerprint({ ...base, actorId: 'user_456' }),
    ).not.toBe(createIdempotencyFingerprint(base));
    expect(
      createIdempotencyFingerprint({
        ...base,
        organizationId: 'org_other',
      }),
    ).not.toBe(createIdempotencyFingerprint(base));
    expect(
      createIdempotencyFingerprint({
        ...base,
        requestBody: { answer: 'hello', metadata: { level: 3 } },
      }),
    ).not.toBe(createIdempotencyFingerprint(base));
  });

  // Stored idempotency records are keyed on this digest. Updated deliberately
  // for #2402 when `environment` entered the fingerprint for gateway
  // operations; management operations (`environment: null`) omit the field so
  // their pre-change and N-1 rollback digests stay unchanged.
  it('keeps producing the digest already stored for known environment-scoped and management requests', () => {
    expect(
      createIdempotencyFingerprint({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        environment: 'production',
        actorId: 'user_123',
        requestBody: {
          answer: 'hello',
          metadata: { level: 2 },
          tags: ['b', 'a'],
        },
      }),
    ).toBe('8d6aae555e36c1eb785ae077d1cdf9eea1b2f3ccdd5e44a6d1cc32b6cecc3fbe');

    expect(
      createIdempotencyFingerprint({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        environment: null,
        actorId: 'user_123',
        requestBody: {
          answer: 'hello',
          metadata: { level: 2 },
          tags: ['b', 'a'],
        },
      }),
    ).toBe('524754b57971dc45076cb65af89574cb61410c4a327e67afef52d802ed75355e');
  });
});
