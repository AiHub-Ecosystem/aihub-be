import {
  createIdempotencyFingerprint,
  idempotencyEnvironment,
} from './idempotency-fingerprint';

describe('idempotencyEnvironment', () => {
  it.each([
    ['sandbox', 'sandbox'],
    ['production', 'production'],
    ['staging', 'production'],
    ['development', 'production'],
    [undefined, 'production'],
  ] as const)('normalizes %s to %s', (value, expected) => {
    expect(idempotencyEnvironment(value)).toBe(expected);
  });
});

describe('idempotency fingerprint', () => {
  it('includes organization, operation, environment, actor, and request body in the hash', () => {
    const base = {
      organizationId: 'org_acme',
      operation: 'writing.task1.grade' as const,
      environment: 'production' as const,
      actorId: 'user_123',
      requestBody: { answer: 'hello', metadata: { level: 2 } },
    };

    expect(
      createIdempotencyFingerprint({ ...base, environment: 'sandbox' }),
    ).not.toBe(createIdempotencyFingerprint(base));
    expect(
      createIdempotencyFingerprint({ ...base, environment: 'sandbox' }),
    ).not.toBe(createIdempotencyFingerprint({ ...base, environment: null }));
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

  // Stored idempotency records are keyed on this digest. Production and
  // management (`environment: null`) omit `environment` from canonical JSON so
  // existing Production records and N-1 rollback replicas stay compatible;
  // Sandbox includes `environment: 'sandbox'` (#2402).
  it('keeps producing the digest already stored for known Production, management, and Sandbox requests', () => {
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
    ).toBe('524754b57971dc45076cb65af89574cb61410c4a327e67afef52d802ed75355e');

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

    expect(
      createIdempotencyFingerprint({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        environment: 'sandbox',
        actorId: 'user_123',
        requestBody: {
          answer: 'hello',
          metadata: { level: 2 },
          tags: ['b', 'a'],
        },
      }),
    ).toBe('0fd36cded08f3b06d91bbae5b2f38ad5bbe44458acb72617beffeefdc8b73a0e');
  });
});
