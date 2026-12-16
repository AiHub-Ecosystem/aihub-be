import {
  identityProviderUnavailable,
  invalidSignedUserAssertion,
} from '@/modules/identity/shared/application/user-identity-errors';
import type { UserAssertionFailureBudgetPort } from './user-assertion-failure-budget.port';
import { UserIdentityResolver } from './user-identity-resolver';

describe('AIHUB-generated User Identity', () => {
  function resolver(config: null | Error) {
    return new UserIdentityResolver(
      {
        async findActiveByOrganizationId() {
          if (config instanceof Error) throw config;
          return config;
        },
      },
      {
        async verify() {
          throw new Error('Unexpected assertion verification');
        },
      },
    );
  }

  it('uses the generated ID in declared mode', async () => {
    await expect(
      resolver(null).resolve({
        organizationId: 'org_test',
        generate: () => 'guest_123',
      }),
    ).resolves.toEqual({
      organizationId: 'org_test',
      userId: 'guest_123',
      mode: 'declared_id',
      scopes: [],
    });
  });

  it('fails closed if the saved identity mode cannot be read', async () => {
    await expect(
      resolver(new Error('configuration unavailable')).resolve({
        organizationId: 'org_test',
        generate: () => {
          throw new Error('Unexpected ID generation');
        },
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
  });

  it('rejects an assertion when configuration changes during verification', async () => {
    const oldConfig = {
      organizationId: 'org_test',
      jwksCacheVersion: '1',
      issuer: 'https://issuer.test',
      jwksUrl: null,
      publicKeysJwks: { keys: [] },
      allowedAlgorithms: ['RS256'] as const,
      maxAssertionTtlSeconds: 300,
      status: 'active' as const,
    };
    const newConfig = { ...oldConfig, jwksCacheVersion: '2' };
    let currentConfig = oldConfig;
    const verificationStarted = Promise.withResolvers<void>();
    const releaseVerification = Promise.withResolvers<void>();
    const resolver = new UserIdentityResolver(
      {
        findActiveByOrganizationId: async () => currentConfig,
      },
      {
        async verify(input) {
          verificationStarted.resolve();
          await releaseVerification.promise;
          if (input.isConfigurationCurrent === undefined) {
            throw new Error('configuration revalidation is unavailable');
          }
          if (!(await input.isConfigurationCurrent())) {
            throw invalidSignedUserAssertion();
          }
          return {
            userId: 'user_test',
            organizationId: input.organizationId,
            scopes: [],
            mode: 'signed_assertion' as const,
          };
        },
      },
    );
    const result = resolver.resolve({
      organizationId: 'org_test',
      value: 'signed-assertion',
    });

    await verificationStarted.promise;
    currentConfig = newConfig;
    releaseVerification.resolve();

    await expect(result).rejects.toMatchObject({
      code: 'INVALID_USER_IDENTITY',
    });
  });
});

describe('signed assertion failure budget', () => {
  const activeConfig = {
    organizationId: 'org_test',
    issuer: 'https://issuer.test',
    jwksUrl: null,
    publicKeysJwks: { keys: [] },
    allowedAlgorithms: ['RS256'] as const,
    maxAssertionTtlSeconds: 300,
    status: 'active' as const,
  };

  function budget(options: { readonly allowed?: boolean } = {}) {
    const releases: number[] = [];
    const reserves: { keyId: string; limit: number }[] = [];
    const port: UserAssertionFailureBudgetPort = {
      reserveFailure: async (request) => {
        reserves.push(request);
        if (options.allowed === false) {
          return { allowed: false, retryAfterMs: 42_000 };
        }
        return {
          allowed: true,
          reservation: {
            release: async () => {
              releases.push(1);
            },
          },
        };
      },
    };
    return { port, releases, reserves };
  }

  function resolver(
    verify: () => Promise<never>,
    failureBudget: UserAssertionFailureBudgetPort,
  ) {
    return new UserIdentityResolver(
      {
        findActiveByOrganizationId: async () => activeConfig,
      },
      { verify },
      failureBudget,
    );
  }

  it('keeps the unit when verification fails, so a bad assertion counts once', async () => {
    let verifications = 0;
    const failureBudget = budget();
    const subject = resolver(async () => {
      verifications += 1;
      throw invalidSignedUserAssertion();
    }, failureBudget.port);

    await expect(
      subject.resolve({
        value: 'bad-assertion',
        organizationId: 'org_test',
        apiKeyId: 'ak_backend',
        failureBudgetLimit: 10,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_USER_IDENTITY' });

    expect(failureBudget.reserves).toEqual([
      { keyId: 'ak_backend', limit: 10 },
    ]);
    expect(failureBudget.releases).toHaveLength(0);
    expect(verifications).toBe(1);
  });

  it('releases the unit when verification succeeds', async () => {
    const failureBudget = budget();
    const subject = new UserIdentityResolver(
      { findActiveByOrganizationId: async () => activeConfig },
      {
        verify: async (input) => ({
          userId: 'user_test',
          organizationId: input.organizationId,
          scopes: [],
          mode: 'signed_assertion' as const,
        }),
      },
      failureBudget.port,
    );

    await expect(
      subject.resolve({
        value: 'good-assertion',
        organizationId: 'org_test',
        apiKeyId: 'ak_backend',
        failureBudgetLimit: 10,
      }),
    ).resolves.toMatchObject({ mode: 'signed_assertion' });
    expect(failureBudget.releases).toHaveLength(1);
  });

  it('releases the unit on an outage that is not the caller’s failure', async () => {
    const failureBudget = budget();
    const subject = resolver(async () => {
      throw identityProviderUnavailable(new Error('jwks down'));
    }, failureBudget.port);

    await expect(
      subject.resolve({
        value: 'assertion',
        organizationId: 'org_test',
        apiKeyId: 'ak_backend',
        failureBudgetLimit: 10,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
    expect(failureBudget.releases).toHaveLength(1);
  });

  it('refuses before verification once the budget is spent', async () => {
    const failureBudget = budget({ allowed: false });
    let verifications = 0;
    const subject = resolver(async () => {
      verifications += 1;
      throw invalidSignedUserAssertion();
    }, failureBudget.port);

    await expect(
      subject.resolve({
        value: 'assertion',
        organizationId: 'org_test',
        apiKeyId: 'ak_backend',
        failureBudgetLimit: 10,
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      retryAfterMs: 42_000,
    });
    expect(verifications).toBe(0);
  });

  it('does not consult the budget for a declared ID', async () => {
    const failureBudget = budget({ allowed: false });
    const subject = new UserIdentityResolver(
      { findActiveByOrganizationId: async () => null },
      {
        verify: async () => {
          throw new Error('Unexpected assertion verification');
        },
      },
      failureBudget.port,
    );

    await expect(
      subject.resolve({
        organizationId: 'org_test',
        generate: () => 'guest_1',
      }),
    ).resolves.toMatchObject({ mode: 'declared_id' });
    expect(failureBudget.reserves).toHaveLength(0);
  });
});
