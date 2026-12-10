import { invalidSignedUserAssertion } from '@/modules/identity/shared/application/user-identity-errors';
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
