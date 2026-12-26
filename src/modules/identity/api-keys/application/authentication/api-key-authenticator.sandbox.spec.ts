import {
  type ApiKeyShapeSatisfies,
  type UserIdentityShapeSatisfies,
  VALID_KEY,
  activeRecord,
  createAuthenticator,
} from '../../../../../../test/support/identity/api-key-authenticator.spec-support';
import { AUTH_FAILURE_LIMIT } from './api-key-authenticator';

describe('ApiKeyAuthenticator', () => {
  it('keeps the Organization RPM and exposes the Sandbox per-key cap separately', async () => {
    const { authenticator } = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox', 'production'],
    });

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'sandbox' as const,
        clientIp: '203.0.113.10',
      }),
    ).resolves.toMatchObject({
      rateLimitRpm: 600,
      sandboxRateLimitRpm: 5,
    });

    const productionKey = await authenticator.authenticate({
      value: VALID_KEY,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    });
    expect(productionKey.rateLimitRpm).toBe(600);
    expect(productionKey).not.toHaveProperty('sandboxRateLimitRpm');
  });

  it('reads Sandbox keys from Postgres on every request without reading or populating the key cache', async () => {
    const { authenticator, repository, cache, failures } = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    cache.value = { ...activeRecord, status: 'revoked' };
    const credentials = {
      value: VALID_KEY,
      environment: 'sandbox' as const,
      clientIp: '203.0.113.10',
    };

    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({
      organizationId: 'org_acme',
    });
    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({
      organizationId: 'org_acme',
    });

    expect(repository.calls).toBe(2);
    expect(cache.getCalls).toBe(0);
    expect(cache.setCalls).toBe(0);
    expect(cache.missCalls).toBe(0);
    expect(failures.sandboxLookups).toBe(2);
  });

  it('does not let another Sandbox customer’s failures behind a NAT block this key', async () => {
    const { authenticator, failures } = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    failures.failures = AUTH_FAILURE_LIMIT;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'sandbox' as const,
        clientIp: '203.0.113.10',
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });
  });

  it('applies the Sandbox per-key limit before the control-plane lookup', async () => {
    const { authenticator, repository, failures } = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    failures.sandboxLookupAllowed = false;

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'sandbox' as const,
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(repository.calls).toBe(0);
  });

  it('observes revocation on a forced-fresh grade authorization despite a cached positive record', async () => {
    const { authenticator, repository, cache } = createAuthenticator();
    cache.value = activeRecord;
    const credentials = {
      value: VALID_KEY,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
      forceFresh: true,
    };

    await expect(
      authenticator.authenticate(credentials),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });
    repository.record = { ...activeRecord, status: 'revoked' };
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      { code: 'UNAUTHORIZED' },
    );
    expect(repository.calls).toBe(2);
    expect(cache.getCalls).toBe(0);
    expect(cache.setCalls).toBe(0);
  });

  it.each([
    ['aihub_sandbox_', 'sandbox'],
    ['aihub_prod_', 'production'],
  ] as const)(
    'authenticates a credential issued under the %s prefix only in its own environment',
    async (prefix, environment) => {
      const { authenticator } = createAuthenticator({
        ...activeRecord,
        allowedEnvironments: [environment],
      });
      const value = `${prefix}${'A'.repeat(43)}`;

      await expect(
        authenticator.authenticate({
          value,
          environment,
          clientIp: '203.0.113.10',
        }),
      ).resolves.toMatchObject({ organizationId: 'org_acme' });
      await expect(
        authenticator.authenticate({
          value,
          environment: 'development' as const,
          clientIp: '203.0.113.10',
        }),
      ).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_ALLOWED' });
    },
  );

  it('keeps its output shapes assignable to the Gateway declarations', () => {
    const apiKey: ApiKeyShapeSatisfies = true;
    const userIdentity: UserIdentityShapeSatisfies = true;
    expect([apiKey, userIdentity]).toEqual([true, true]);
  });
});
