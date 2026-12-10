import { Value } from '@sinclair/typebox/value';

import {
  RequestIdEnvelopeSchema,
  WritingUserIdentityHarness,
  gradePayload,
} from '../../../../../test/support/writing/writing-user-identity.controller.spec-support';

describe('Writing user identity HTTP flow', () => {
  const harness = new WritingUserIdentityHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('verifies a valid assertion, binds its actor, and keeps it out of the dispatch body', async () => {
    const signed = await harness.assertion();
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders(signed),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(200);
    expect(harness.capturedContext).toMatchObject({
      organizationId: 'org_acme',
      userId: 'user_123',
    });
  });

  it.each([
    ['cross-tenant', { issuer: 'https://other.example' }],
    ['expired', { expiration: Math.floor(Date.now() / 1_000) - 61 }],
  ])('rejects %s assertions without dispatching', async (_name, options) => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders(await harness.assertion(options)),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'INVALID_USER_IDENTITY',
        message:
          'User identity must be a valid Signed User Assertion for this Organization',
      },
    });
    expect(harness.capturedContext).toBeUndefined();
  });

  it('rejects a Declared User ID when the Organization requires Signed User Assertions', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders('student_456'),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'INVALID_USER_IDENTITY',
        message:
          'User identity must be a valid Signed User Assertion for this Organization',
      },
    });
    expect(harness.capturedContext).toBeUndefined();
  });

  it('returns the provider-unavailable error without exposing provider details', async () => {
    harness.providerUnavailable = true;
    harness.identityConfig = {
      ...harness.identityConfig,
      jwksUrl: 'https://id.acme.edu/.well-known/jwks.json',
      publicKeysJwks: null,
    };

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders(await harness.assertion()),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(503);
    const body = response.json<unknown>();
    expect(body).toMatchObject({
      error: {
        code: 'IDENTITY_PROVIDER_UNAVAILABLE',
        message: 'Identity provider is unavailable',
        retryable: true,
      },
    });
    expect(Value.Check(RequestIdEnvelopeSchema, body)).toBe(true);
    expect(response.payload).not.toContain('provider down');
    expect(harness.capturedContext).toBeUndefined();
  });

  it('reports an identity-configuration store failure as an outage, never as declared mode', async () => {
    harness.configStoreDown = true;

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/grade',
      headers: harness.apiKeyHeaders('student_456'),
      payload: gradePayload,
    });

    expect(response.statusCode).toBe(503);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'IDENTITY_PROVIDER_UNAVAILABLE' },
    });
    expect(response.payload).not.toContain('connection refused');
    expect(harness.capturedContext).toBeUndefined();
  });
});
