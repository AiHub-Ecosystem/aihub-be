import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';
import type {
  IdentityConfigPrecondition,
  OrganizationIdentityConfigRepositoryPort,
  SaveOrganizationIdentityConfigInput,
  SaveOrganizationIdentityConfigResult,
  StoredOrganizationIdentityConfig,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import type { JwksCachePort } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import { jsonWebKeyThumbprint } from './jwk-thumbprint';
import { SetOrganizationIdentityConfig } from './set-organization-identity-config';

const ORGANIZATION_ID = 'org_acme';
const USER_ID = 'usr_01J00000000000000000000000';

const saved: StoredOrganizationIdentityConfig = {
  organizationId: ORGANIZATION_ID,
  jwksCacheVersion: '4',
  issuer: 'https://acme.edu',
  jwksUrl: null,
  publicKeysJwks: {
    keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
  },
  allowedAlgorithms: ['RS256'],
  maxAssertionTtlSeconds: 300,
  status: 'active',
  updatedAt: new Date('2026-10-30T00:00:00.000Z'),
  revision: '9',
};

const ownerMembership: Pick<OrganizationMembershipPort, 'resolveMembership'> = {
  resolveMembership: async ({ organizationId, userId }) => ({
    kind: 'active',
    membership: {
      organizationId,
      userId,
      organizationStatus: 'active',
      role: 'owner',
      status: 'active',
    },
  }),
};

const remoteKeys: Pick<JwksKeyProviderPort, 'validateRemote'> = {
  validateRemote: async () => ({ keys: [] }),
};

function subject(result: SaveOrganizationIdentityConfigResult) {
  const saves: SaveOrganizationIdentityConfigInput[] = [];
  const deleted: string[] = [];
  const configs: Pick<
    OrganizationIdentityConfigRepositoryPort,
    'saveForOwner'
  > = {
    saveForOwner: async (input) => {
      saves.push(input);
      return result;
    },
  };
  const cache: Pick<JwksCachePort, 'deleteJwks'> = {
    deleteJwks: async (_organizationId, version) => {
      deleted.push(version);
    },
  };
  return {
    setter: new SetOrganizationIdentityConfig(
      ownerMembership,
      configs,
      remoteKeys,
      cache,
    ),
    saves,
    deleted,
  };
}

function setInput(precondition?: IdentityConfigPrecondition) {
  return {
    context: createRequestContext({
      requestId: 'req_01J00000000000000000000000',
      receivedAt: new Date('2026-10-30T00:00:00.000Z'),
      deadlineMs: 5_000,
      userId: USER_ID,
      scopes: [],
    }),
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    issuer: 'https://acme.edu',
    publicKeysJwks: undefined,
    jwksUrl: 'https://acme.edu/jwks.json',
    ...(precondition === undefined ? {} : { precondition }),
  };
}

describe('SetOrganizationIdentityConfig precondition (ADR-0132)', () => {
  it('hands the repository the revision the caller read', async () => {
    const { setter, saves } = subject({ kind: 'saved', config: saved });

    await setter.set(setInput({ kind: 'revision', revision: '8' }));

    expect(saves[0]?.precondition).toEqual({ kind: 'revision', revision: '8' });
  });

  it('hands the repository a create-only request', async () => {
    const { setter, saves } = subject({ kind: 'saved', config: saved });

    await setter.set(setInput({ kind: 'absent' }));

    expect(saves[0]?.precondition).toEqual({ kind: 'absent' });
  });

  it('keeps an unconditional write unconditional', async () => {
    const { setter, saves } = subject({ kind: 'saved', config: saved });

    await setter.set(setInput());

    expect(saves[0]).not.toHaveProperty('precondition');
  });

  it('answers PRECONDITION_FAILED and leaves the JWKS cache alone when the revision is stale', async () => {
    const { setter, deleted } = subject({ kind: 'precondition_failed' });

    let thrown: unknown;
    try {
      await setter.set(setInput({ kind: 'revision', revision: '8' }));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppError);
    expect(thrown).toMatchObject({
      code: 'PRECONDITION_FAILED',
      httpStatus: 412,
      retryable: false,
    });
    expect(deleted).toEqual([]);
  });

  it('returns the stored configuration with its revision on success', async () => {
    const { setter } = subject({ kind: 'saved', config: saved });

    const config = await setter.set(
      setInput({ kind: 'revision', revision: '8' }),
    );

    expect(config.revision).toBe('9');
  });
});

interface RecoveryState {
  config: StoredOrganizationIdentityConfig | null;
  purges: number;
  purgeFailuresLeft: number;
  auditEvents: number;
}

function recoverySubject(initial: StoredOrganizationIdentityConfig | null) {
  const state: RecoveryState = {
    config: initial,
    purges: 0,
    purgeFailuresLeft: 1,
    auditEvents: 0,
  };
  const configs: Pick<
    OrganizationIdentityConfigRepositoryPort,
    'saveForOwner'
  > = {
    saveForOwner: async (input) => {
      const current = state.config;
      if (input.precondition !== undefined) {
        const satisfied =
          input.precondition.kind === 'absent'
            ? current === null
            : current !== null &&
              current.revision === input.precondition.revision;
        if (!satisfied) {
          return { kind: 'precondition_failed' };
        }
      }
      const unchanged =
        current !== null &&
        current.issuer === input.issuer &&
        current.jwksUrl === input.jwksUrl &&
        JSON.stringify(current.publicKeysJwks) ===
          JSON.stringify(input.publicKeysJwks) &&
        JSON.stringify(current.allowedAlgorithms) ===
          JSON.stringify(input.allowedAlgorithms) &&
        current.maxAssertionTtlSeconds === input.maxAssertionTtlSeconds;
      // ADR-0132: the trigger keeps the revision when an update changes nothing.
      const next: StoredOrganizationIdentityConfig =
        unchanged && current !== null
          ? current
          : {
              ...saved,
              issuer: input.issuer,
              jwksUrl: input.jwksUrl,
              publicKeysJwks: input.publicKeysJwks,
              allowedAlgorithms: input.allowedAlgorithms,
              maxAssertionTtlSeconds: input.maxAssertionTtlSeconds,
              revision: String(Number(current?.revision ?? '0') + 1),
              jwksCacheVersion: String(
                Number(current?.jwksCacheVersion ?? '0') + 1,
              ),
            };
      if (!unchanged) {
        state.auditEvents += 1;
      }
      state.config = next;
      return { kind: unchanged ? 'unchanged' : 'saved', config: next };
    },
  };
  const cache: Pick<JwksCachePort, 'deleteJwks'> = {
    deleteJwks: async () => {
      state.purges += 1;
      if (state.purgeFailuresLeft > 0) {
        state.purgeFailuresLeft -= 1;
        throw new Error('identity cache unavailable');
      }
    },
  };
  return {
    setter: new SetOrganizationIdentityConfig(
      ownerMembership,
      configs,
      remoteKeys,
      cache,
    ),
    state,
  };
}

describe('SetOrganizationIdentityConfig recovery after a committed save whose purge failed (#2342)', () => {
  it.each<
    [
      string,
      StoredOrganizationIdentityConfig | null,
      IdentityConfigPrecondition,
    ]
  >([
    [
      'If-Match',
      { ...saved, revision: '3', jwksCacheVersion: '4' },
      { kind: 'revision', revision: '3' },
    ],
    ['If-None-Match: *', null, { kind: 'absent' }],
  ])(
    'refuses an identical %s retry without a second purge, then recovers with the committed revision',
    async (_label, initial, precondition) => {
      const { setter, state } = recoverySubject(initial);

      await expect(setter.set(setInput(precondition))).rejects.toMatchObject({
        code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
        retryable: true,
      });
      expect(state).toMatchObject({ purges: 1, auditEvents: 1 });

      await expect(setter.set(setInput(precondition))).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        httpStatus: 412,
      });
      expect(state).toMatchObject({ purges: 1, auditEvents: 1 });

      const committed = state.config;
      if (committed === null) {
        throw new Error('expected a committed configuration');
      }
      await setter.set(
        setInput({ kind: 'revision', revision: committed.revision }),
      );

      expect(state).toMatchObject({ purges: 2, auditEvents: 1 });
    },
  );

  it('retries the purge by repeating an unconditional write', async () => {
    const { setter, state } = recoverySubject({ ...saved, revision: '3' });

    await expect(setter.set(setInput())).rejects.toMatchObject({
      code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
    });
    await setter.set(setInput());

    expect(state).toMatchObject({ purges: 2, auditEvents: 1 });
  });

  it('retries the purge by repeating an unchanged conditional write', async () => {
    const { setter, state } = recoverySubject({
      ...saved,
      revision: '3',
      jwksCacheVersion: '4',
      jwksUrl: 'https://acme.edu/jwks.json',
      publicKeysJwks: null,
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
    });
    const input = {
      ...setInput({ kind: 'revision', revision: '3' }),
      allowedAlgorithms: ['RS256'] as const,
      maxAssertionTtlSeconds: 300,
    };

    await expect(setter.set(input)).rejects.toMatchObject({
      code: 'IDENTITY_CONFIG_CACHE_UNAVAILABLE',
      retryable: true,
    });
    expect(state).toMatchObject({ purges: 1, auditEvents: 0 });

    await setter.set(input);

    expect(state).toMatchObject({ purges: 2, auditEvents: 0 });
    expect(state.config?.revision).toBe('3');
  });
});

describe('SetOrganizationIdentityConfig issuer control', () => {
  it('refuses inline keys unless the operator provisions them', async () => {
    const { setter, saves } = subject({ kind: 'saved', config: saved });

    await expect(
      setter.set({
        ...setInput(),
        jwksUrl: null,
        publicKeysJwks: {
          keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });

    expect(saves).toEqual([]);
  });

  it('refuses a JWKS host outside the issuer origin', async () => {
    const { setter, saves } = subject({ kind: 'saved', config: saved });

    await expect(
      setter.set({
        ...setInput(),
        jwksUrl: 'https://keys.example.net/jwks.json',
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });

    expect(saves).toEqual([]);
  });

  it('refuses a JWKS URL on a different port from the issuer origin', async () => {
    const { setter, saves } = subject({ kind: 'saved', config: saved });

    await expect(
      setter.set({
        ...setInput(),
        issuer: 'https://acme.edu:8443',
        jwksUrl: 'https://acme.edu/jwks.json',
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });

    expect(saves).toEqual([]);
  });

  it('thumbprints the keys the fetched URL source validated', async () => {
    const remoteKeys = {
      keys: [
        {
          kty: 'EC',
          crv: 'P-256',
          x: 'MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4',
          y: '4Etl6SRW2YiLUrN5vfvCDHh+R8Xht8bUvbBpA7utIGY',
        },
      ],
    };
    const saves: SaveOrganizationIdentityConfigInput[] = [];
    const configs: Pick<
      OrganizationIdentityConfigRepositoryPort,
      'saveForOwner'
    > = {
      saveForOwner: async (input) => {
        saves.push(input);
        return { kind: 'saved', config: saved };
      },
    };
    const setter = new SetOrganizationIdentityConfig(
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
      configs,
      { validateRemote: async () => remoteKeys },
      { deleteJwks: async () => undefined },
    );

    await setter.set({
      ...setInput(),
      publicKeysJwks: undefined,
      jwksUrl: 'https://acme.edu/jwks.json',
    });

    expect(saves[0]?.keyThumbprints).toEqual([
      jsonWebKeyThumbprint(remoteKeys.keys[0] as never),
    ]);
  });

  it('refuses a key it cannot thumbprint rather than trusting it unrecorded', async () => {
    const setter = new SetOrganizationIdentityConfig(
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
      {
        saveForOwner: async () => {
          throw new Error('must not save');
        },
      },
      { validateRemote: async () => ({ keys: [{ kty: 'oct', k: 'secret' }] }) },
      { deleteJwks: async () => undefined },
    );

    await expect(
      setter.set({
        ...setInput(),
        publicKeysJwks: undefined,
        jwksUrl: 'https://acme.edu/jwks.json',
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });
  });
});
