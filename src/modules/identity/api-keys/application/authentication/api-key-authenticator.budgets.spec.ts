import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import {
  VALID_KEY,
  activeRecord,
  createAuthenticator,
  rejectedAuthCount,
  rejectedRateLimitCount,
} from '../../../../../../test/support/identity/api-key-authenticator.spec-support';
import { AUTH_FAILURE_LIMIT } from './api-key-authenticator';

describe('ApiKeyAuthenticator', () => {
  it('returns 429 after the brute-force threshold is reached', async () => {
    const { authenticator, failures } = createAuthenticator(null);
    failures.failures = 19;

    const error = await authenticator
      .authenticate({
        value: 'not-a-key',
        environment: 'development',
        clientIp: '203.0.113.10',
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('RATE_LIMITED');
    expect((error as AppError).httpStatus).toBe(429);
  });

  it('rejects a fresh guess without touching Postgres once the IP is over the brute-force threshold', async () => {
    const before = await rejectedAuthCount();
    const { authenticator, repository, failures } = createAuthenticator(null);
    failures.failures = AUTH_FAILURE_LIMIT;

    const error = await authenticator
      .authenticate({
        value: VALID_KEY,
        environment: 'development',
        clientIp: '203.0.113.10',
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('RATE_LIMITED');
    expect(repository.calls).toBe(0);
    expect(await rejectedAuthCount()).toBe(before + 1);
  });

  it('fails closed when the failure counter port throws or returns an unusable count', async () => {
    const { authenticator, repository, failures } = createAuthenticator(null);
    failures.get = () => Promise.reject(new Error('unexpected failure'));

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    expect(repository.calls).toBe(0);

    for (const invalid of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      failures.get = () => Promise.resolve(invalid);
      await expect(
        authenticator.authenticate({
          value: VALID_KEY,
          environment: 'production',
          clientIp: '203.0.113.10',
        }),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    }
    expect(repository.calls).toBe(0);
  });

  it('fails closed on invalid credentials if recording the failure rejects unexpectedly', async () => {
    const { authenticator, failures } = createAuthenticator(null);
    failures.recordFailure = () =>
      Promise.reject(new Error('unexpected write error'));

    await expect(
      authenticator.authenticate({
        value: 'not-a-key',
        environment: 'production',
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
  });

  it('refuses an uncached lookup before Postgres when the deployment-wide budget is spent', async () => {
    const before = await rejectedRateLimitCount();
    const { authenticator, repository, failures } = createAuthenticator();
    failures.uncachedLookupAllowed = false;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryable: true,
      retryAfterMs: 45_000,
    });
    expect(repository.calls).toBe(0);
    expect(await rejectedRateLimitCount()).toBe(before + 1);
    const metrics = await getMetrics();
    expect(metrics).not.toContain(VALID_KEY);
    expect(metrics).not.toContain(hashApiKey(VALID_KEY));
    expect(metrics).not.toContain('203.0.113.10');
  });

  it('does not spend the lookup budget on a cached key or on a malformed credential', async () => {
    const { authenticator, cache, failures } = createAuthenticator();
    cache.value = activeRecord;

    await authenticator.authenticate({
      value: VALID_KEY,
      environment: 'production',
      clientIp: '203.0.113.10',
    });
    await authenticator
      .authenticate({
        value: 'not-a-key',
        environment: 'production',
        clientIp: '203.0.113.10',
      })
      .catch(() => undefined);

    expect(failures.uncachedLookups).toBe(0);
  });

  it('still authenticates a cached key while the uncached lookup budget is exhausted', async () => {
    const { authenticator, cache, failures } = createAuthenticator();
    cache.value = activeRecord;
    failures.uncachedLookupAllowed = false;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });
  });

  it('spends the lookup budget on Sandbox fresh reads as well', async () => {
    const { authenticator, repository, failures } = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    failures.uncachedLookupAllowed = false;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'sandbox',
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(failures.uncachedLookups).toBe(1);
    expect(repository.calls).toBe(0);
  });

  it('passes a budgeted miss to the bounded cache port', async () => {
    const { authenticator, repository, cache } = createAuthenticator(null);

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(repository.calls).toBe(1);
    expect(cache.missCalls).toBe(1);
  });

  it('does not spend a failure-counter round trip on a valid, already-cached key', async () => {
    const { authenticator, repository, cache, failures } =
      createAuthenticator();
    cache.value = activeRecord;
    let getCalls = 0;
    const originalGet = failures.get.bind(failures);
    failures.get = (ip: string) => {
      getCalls += 1;
      return originalGet(ip);
    };

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });

    expect(repository.calls).toBe(0);
    expect(getCalls).toBe(0);
  });

  it('still accepts a valid, already-cached key even when its IP is over the brute-force threshold', async () => {
    // A NAT'd IP shared with someone else's failed attempts must not block
    // this customer's genuinely valid, cached request.
    const { authenticator, cache, failures } = createAuthenticator();
    cache.value = activeRecord;
    failures.failures = AUTH_FAILURE_LIMIT;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });
  });

  it('still accepts a valid active key on the forced-fresh path even when its IP is over the brute-force threshold', async () => {
    const { authenticator, repository, failures } = createAuthenticator();
    failures.failures = AUTH_FAILURE_LIMIT;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
        forceFresh: true,
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });
    expect(repository.calls).toBe(1);
  });

  it('refuses an unknown key on the forced-fresh path over the threshold with one budgeted lookup', async () => {
    const { authenticator, repository, failures } = createAuthenticator(null);
    failures.failures = AUTH_FAILURE_LIMIT;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
        forceFresh: true,
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    expect(repository.calls).toBe(1);
    expect(failures.uncachedLookups).toBe(1);
  });

  it('refuses revoked and expired keys on the forced-fresh path over the threshold', async () => {
    for (const record of [
      { ...activeRecord, status: 'revoked' as const },
      { ...activeRecord, expiresAt: new Date(0) },
    ]) {
      const { authenticator, repository, failures } =
        createAuthenticator(record);
      failures.failures = AUTH_FAILURE_LIMIT;

      await expect(
        authenticator.authenticate({
          value: VALID_KEY,
          environment: 'production',
          clientIp: '203.0.113.10',
          forceFresh: true,
        }),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
      expect(repository.calls).toBe(1);
    }
  });

  it('refuses a forced-fresh key over the threshold before Postgres when the lookup budget is spent', async () => {
    const { authenticator, repository, failures } = createAuthenticator();
    failures.failures = AUTH_FAILURE_LIMIT;
    failures.uncachedLookupAllowed = false;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production',
        clientIp: '203.0.113.10',
        forceFresh: true,
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    expect(repository.calls).toBe(0);
    expect(failures.uncachedLookups).toBe(1);
  });
});
