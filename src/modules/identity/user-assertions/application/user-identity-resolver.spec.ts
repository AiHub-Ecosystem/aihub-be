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
});
