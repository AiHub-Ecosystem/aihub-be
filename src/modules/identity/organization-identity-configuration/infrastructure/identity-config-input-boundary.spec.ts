import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { StoredOrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import type { PreparedIdentityConfigChange } from '@/modules/identity/organization-identity-configuration/application/prepare-identity-config-change';
import { SetOrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/set-organization-identity-config';
import { SetOrganizationIdentityConfigForOperator } from '@/modules/identity/organization-identity-configuration/application/set-organization-identity-config-for-operator';
import {
  TEST_RSA_1024_MODULUS,
  TEST_RSA_2048_MODULUS,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import { fetchRemoteJwks } from '@/modules/identity/user-assertions/infrastructure/jwks/jwks-remote-fetch';

const ORGANIZATION_ID = 'org_acme';
const USER_ID = 'usr_01J00000000000000000000000';
const ISSUER = 'https://acme.edu';
const JWKS_URL = 'https://acme.edu:443/jwks.json';
const NOW = new Date('2026-12-09T00:00:00.000Z');

function fixture(count: number, modulus = TEST_RSA_2048_MODULUS) {
  const jwks = {
    keys: Array.from({ length: count }, (_unused, index) => ({
      kty: 'RSA',
      n: modulus,
      e: 'AQAB',
      kid: `key-${index}`,
    })),
  };
  const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
  const resolve4 = jest.fn(async () => ['8.8.8.8']);
  const resolve6 = jest.fn(async () => []);
  const resolverFactory = jest.fn(() => ({
    resolve4,
    resolve6,
    cancel: () => undefined,
  }));
  const keys: Pick<JwksKeyProviderPort, 'validateRemote'> = {
    validateRemote: ({ url }) => fetchRemoteJwks(url, fetcher, resolverFactory),
  };
  const save = jest.fn(
    async (
      input: PreparedIdentityConfigChange,
    ): Promise<{
      kind: 'saved';
      config: StoredOrganizationIdentityConfig;
    }> => ({
      kind: 'saved',
      config: {
        organizationId: ORGANIZATION_ID,
        jwksCacheVersion: '2',
        issuer: input.issuer,
        jwksUrl: input.jwksUrl,
        publicKeysJwks: input.publicKeysJwks,
        allowedAlgorithms: input.allowedAlgorithms,
        maxAssertionTtlSeconds: input.maxAssertionTtlSeconds,
        status: 'active',
        updatedAt: NOW,
        revision: '2',
      },
    }),
  );
  const cache = { deleteJwks: jest.fn(async () => undefined) };
  const owner = new SetOrganizationIdentityConfig(
    {
      resolveMembership: async () => ({
        kind: 'active',
        membership: {
          organizationId: ORGANIZATION_ID,
          userId: USER_ID,
          organizationStatus: 'active',
          role: 'owner',
          status: 'active',
        },
      }),
    },
    { saveForOwner: save },
    keys,
    cache,
  );
  const operator = new SetOrganizationIdentityConfigForOperator(
    {
      findByOrganizationId: async () => null,
      setForOperator: save,
      disableForOperator: async () => ({ kind: 'config_not_found' }),
      close: async () => undefined,
    },
    keys,
    cache,
  );
  return { jwks, fetcher, resolverFactory, save, cache, owner, operator };
}

function ownerInput(jwksUrl = JWKS_URL) {
  return {
    context: createRequestContext({
      requestId: 'req_01J00000000000000000000000',
      receivedAt: NOW,
      deadlineMs: 5_000,
      userId: USER_ID,
      scopes: [],
    }),
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    issuer: ISSUER,
    jwksUrl,
  };
}

const operatorInput = {
  requestId: 'req_01J00000000000000000000000',
  occurredAt: NOW,
  actorUsername: 'operator',
  organizationId: ORGANIZATION_ID,
  disableOnly: false,
  issuer: ISSUER,
};

describe('identity configuration input boundary (#503)', () => {
  it.each(['owner', 'operator'] as const)(
    '%s saves a remote 16-key document through the real fetch boundary',
    async (actor) => {
      const { owner, operator, save, cache, fetcher } = fixture(16);

      await (actor === 'owner'
        ? owner.set(ownerInput())
        : operator.set({ ...operatorInput, jwksUrl: JWKS_URL }));

      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0]?.[0].keyThumbprints).toHaveLength(16);
      expect(save.mock.calls[0]?.[0].sourceKind).toBe('url');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(cache.deleteJwks).toHaveBeenCalledWith(ORGANIZATION_ID, '2');
    },
  );

  it.each(['owner', 'operator'] as const)(
    '%s refuses a remote 17-key document without saving or purging',
    async (actor) => {
      const { owner, operator, save, cache } = fixture(17);

      await expect(
        actor === 'owner'
          ? owner.set(ownerInput())
          : operator.set({ ...operatorInput, jwksUrl: JWKS_URL }),
      ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });
      expect(save).not.toHaveBeenCalled();
      expect(cache.deleteJwks).not.toHaveBeenCalled();
    },
  );

  it.each(['owner', 'operator'] as const)(
    '%s refuses a remote 1024-bit RSA key through the config-save path',
    async (actor) => {
      const { owner, operator, save, cache } = fixture(
        1,
        TEST_RSA_1024_MODULUS,
      );

      await expect(
        actor === 'owner'
          ? owner.set(ownerInput())
          : operator.set({ ...operatorInput, jwksUrl: JWKS_URL }),
      ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });
      expect(save).not.toHaveBeenCalled();
      expect(cache.deleteJwks).not.toHaveBeenCalled();
    },
  );

  it('the operator saves 16 inline keys without DNS or a remote fetch', async () => {
    const { operator, jwks, save, cache, resolverFactory, fetcher } =
      fixture(16);

    const result = await operator.set({
      ...operatorInput,
      publicKeysJwks: jwks,
    });

    expect(result).toMatchObject({
      kind: 'saved',
      config: { publicKeysJwks: jwks, status: 'active' },
    });
    expect(save.mock.calls[0]?.[0].keyThumbprints).toHaveLength(16);
    expect(resolverFactory).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(cache.deleteJwks).toHaveBeenCalledWith(ORGANIZATION_ID, '2');
  });

  it('the operator refuses 17 inline keys without saving, purging or fetching', async () => {
    const { operator, jwks, save, cache, resolverFactory, fetcher } =
      fixture(17);

    await expect(
      operator.set({ ...operatorInput, publicKeysJwks: jwks }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });
    expect(save).not.toHaveBeenCalled();
    expect(cache.deleteJwks).not.toHaveBeenCalled();
    expect(resolverFactory).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('the operator refuses a 1024-bit inline RSA key without saving', async () => {
    const { operator, jwks, save, cache, fetcher } = fixture(1);
    await expect(
      operator.set({
        ...operatorInput,
        publicKeysJwks: {
          keys: [{ ...jwks.keys[0], n: TEST_RSA_1024_MODULUS }],
        },
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });
    expect(save).not.toHaveBeenCalled();
    expect(cache.deleteJwks).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['owner', 'operator'] as const)(
    '%s refuses port 8443 before DNS or a remote fetch',
    async (actor) => {
      const { owner, operator, save, cache, resolverFactory, fetcher } =
        fixture(16);
      const issuer = 'https://acme.edu:8443';
      const jwksUrl = `${issuer}/jwks.json`;

      await expect(
        actor === 'owner'
          ? owner.set({ ...ownerInput(jwksUrl), issuer })
          : operator.set({ ...operatorInput, issuer, jwksUrl }),
      ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_URL_UNSAFE' });
      expect(save).not.toHaveBeenCalled();
      expect(cache.deleteJwks).not.toHaveBeenCalled();
      expect(resolverFactory).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
});
