import type {
  DisableOrganizationIdentityConfigForOperatorInput,
  DisableOrganizationIdentityConfigForOperatorResult,
  OrganizationIdentityConfigOperatorPort,
  SetOrganizationIdentityConfigForOperatorInput,
  SetOrganizationIdentityConfigForOperatorResult,
} from '@/modules/identity/organization-identity-configuration/application/operator-organization-identity-config.port';
import type { StoredOrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import type {
  JwksCachePort,
  JwksCacheSnapshot,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import {
  type SetIdentityConfigCliInput,
  runSetIdentityConfigCommand,
} from './identity-config';

const RSA_KEY = {
  kty: 'RSA',
  n: TEST_RSA_2048_MODULUS,
  e: 'AQAB',
} as const;

const SAVED: StoredOrganizationIdentityConfig = {
  organizationId: 'org_acme',
  jwksCacheVersion: '4',
  issuer: 'https://acme.edu',
  jwksUrl: 'https://acme.edu/jwks.json',
  publicKeysJwks: null,
  allowedAlgorithms: ['RS256'],
  maxAssertionTtlSeconds: 300,
  status: 'active',
  updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  revision: '9',
};

class OperatorConfigFake implements OrganizationIdentityConfigOperatorPort {
  readonly setCalls: SetOrganizationIdentityConfigForOperatorInput[] = [];
  readonly disableCalls: DisableOrganizationIdentityConfigForOperatorInput[] =
    [];
  existing: StoredOrganizationIdentityConfig | null = null;
  setResult: SetOrganizationIdentityConfigForOperatorResult = {
    kind: 'saved',
    config: SAVED,
  };
  disableResult: DisableOrganizationIdentityConfigForOperatorResult = {
    kind: 'disabled',
    config: { ...SAVED, status: 'disabled' },
  };
  closed = false;

  async findByOrganizationId(): Promise<StoredOrganizationIdentityConfig | null> {
    return this.existing;
  }

  async setForOperator(
    input: SetOrganizationIdentityConfigForOperatorInput,
  ): Promise<SetOrganizationIdentityConfigForOperatorResult> {
    this.setCalls.push(input);
    return this.setResult;
  }

  async disableForOperator(
    input: DisableOrganizationIdentityConfigForOperatorInput,
  ): Promise<DisableOrganizationIdentityConfigForOperatorResult> {
    this.disableCalls.push(input);
    return this.disableResult;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class JwksCacheFake implements JwksCachePort {
  readonly deleted: [string, string][] = [];

  async getJwks(): Promise<JwksCacheSnapshot> {
    return { generation: '0' };
  }

  setJwks(): Promise<boolean> {
    return Promise.resolve(true);
  }

  async deleteJwks(
    organizationId: string,
    configVersion: string,
  ): Promise<void> {
    this.deleted.push([organizationId, configVersion]);
  }

  async tryAcquireRefresh() {
    return { acquired: true, available: true, ownerToken: 'owner-1' };
  }
}

function run(
  overrides: Partial<SetIdentityConfigCliInput> = {},
  options: {
    readonly keys?: Pick<JwksKeyProviderPort, 'validateRemote'>;
    readonly repository?: OperatorConfigFake;
  } = {},
) {
  const repository = options.repository ?? new OperatorConfigFake();
  const cache = new JwksCacheFake();
  const lines: string[] = [];
  const keys = options.keys ?? {
    validateRemote: async () => ({ keys: [RSA_KEY] }),
  };
  const outcome = runSetIdentityConfigCommand({
    databaseUrl: 'postgres://unused',
    redisUrl: 'redis://unused',
    organizationId: 'org_acme',
    actorUsername: 'aihub-ops-alice',
    disableOnly: false,
    issuer: 'https://acme.edu',
    jwksUrl: 'https://acme.edu/jwks.json',
    repository,
    cache,
    keys,
    emit: (line) => lines.push(line),
    now: () => new Date('2026-12-02T00:00:00.000Z'),
    ...overrides,
  });
  return { outcome, repository, cache, keys, lines };
}

describe('runSetIdentityConfigCommand', () => {
  it('sets a remote configuration through the operator path and invalidates the new version', async () => {
    const { outcome, repository, cache, lines } = run();

    await expect(outcome).resolves.toBe('saved');
    expect(repository.setCalls[0]).toMatchObject({
      organizationId: 'org_acme',
      actorUsername: 'aihub-ops-alice',
      issuer: 'https://acme.edu',
      jwksUrl: 'https://acme.edu/jwks.json',
      sourceKind: 'url',
      allowedAlgorithms: ['RS256', 'ES256'],
      maxAssertionTtlSeconds: 300,
      occurredAt: new Date('2026-12-02T00:00:00.000Z'),
    });
    expect(repository.setCalls[0]?.keyThumbprints).toHaveLength(1);
    expect(repository.setCalls[0]?.requestId).toMatch(
      /^req_[0-9A-HJKMNP-TV-Z]{26}$/,
    );
    expect(cache.deleted).toEqual([['org_acme', '4']]);
    expect(lines).toEqual(['org_acme']);
    expect(repository.closed).toBe(true);
  });

  it('provisions inline keys without fetching a remote JWKS', async () => {
    const validateRemote = jest.fn(async () => ({ keys: [RSA_KEY] }));
    const { outcome, repository } = run(
      { jwksUrl: null, publicKeysJwks: { keys: [RSA_KEY] } },
      { keys: { validateRemote } },
    );

    await expect(outcome).resolves.toBe('saved');
    expect(validateRemote).not.toHaveBeenCalled();
    expect(repository.setCalls[0]).toMatchObject({
      sourceKind: 'inline',
      jwksUrl: null,
      publicKeysJwks: { keys: [RSA_KEY] },
    });
  });

  it('keeps the existing algorithms and TTL when the options are omitted', async () => {
    const repository = new OperatorConfigFake();
    repository.existing = SAVED;

    const { outcome } = run({}, { repository });

    await expect(outcome).resolves.toBe('saved');
    expect(repository.setCalls[0]).toMatchObject({
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
    });
  });

  it('disables through the operator path and still invalidates the cache', async () => {
    const { outcome, repository, cache, lines } = run({ disableOnly: true });

    await expect(outcome).resolves.toBe('disabled');
    expect(repository.disableCalls[0]).toMatchObject({
      organizationId: 'org_acme',
      actorUsername: 'aihub-ops-alice',
      occurredAt: new Date('2026-12-02T00:00:00.000Z'),
    });
    expect(cache.deleted).toEqual([['org_acme', '4']]);
    expect(lines).toEqual(['org_acme']);
  });

  it('reports an already-disabled configuration without recording again', async () => {
    const repository = new OperatorConfigFake();
    repository.disableResult = {
      kind: 'already_disabled',
      config: { ...SAVED, status: 'disabled' },
    };

    const { outcome, lines } = run({ disableOnly: true }, { repository });

    await expect(outcome).resolves.toBe('already_disabled');
    expect(lines).toEqual(['org_acme']);
  });

  it('refuses a JWKS URL and inline keys together through the shared validation', async () => {
    const { outcome, repository } = run({
      jwksUrl: 'https://acme.edu/jwks.json',
      publicKeysJwks: { keys: [RSA_KEY] },
    });

    await expect(outcome).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(repository.setCalls).toEqual([]);
  });

  it.each([
    ['organization_not_found', 'Organization org_acme was not found.'],
    ['actor_invalid', 'aihub-ops-alice is not an active AIHUB User Account.'],
  ] as const)(
    'surfaces %s without touching the cache',
    async (kind, message) => {
      const repository = new OperatorConfigFake();
      repository.setResult = { kind };

      const { outcome, cache, lines } = run({}, { repository });

      await expect(outcome).resolves.toBe(kind);
      expect(lines).toEqual([message]);
      expect(cache.deleted).toEqual([]);
    },
  );

  it('reports a missing configuration on disable', async () => {
    const repository = new OperatorConfigFake();
    repository.disableResult = { kind: 'config_not_found' };

    const { outcome, lines } = run({ disableOnly: true }, { repository });

    await expect(outcome).resolves.toBe('config_not_found');
    expect(lines).toEqual([
      'Organization org_acme has no identity configuration.',
    ]);
  });

  it.each([false, true])(
    'refuses a stale revision without invalidating keys (disable=%s)',
    async (disableOnly) => {
      const repository = new OperatorConfigFake();
      repository.setResult = { kind: 'precondition_failed' };
      repository.disableResult = { kind: 'precondition_failed' };

      const { outcome, cache, lines } = run(
        { disableOnly, expectRevision: '7' },
        { repository },
      );

      await expect(outcome).resolves.toBe('precondition_failed');
      expect(
        (disableOnly ? repository.disableCalls : repository.setCalls)[0],
      ).toMatchObject({
        precondition: { kind: 'revision', revision: '7' },
      });
      expect(cache.deleted).toEqual([]);
      expect(lines).toEqual([
        'The identity configuration changed; read it again before retrying.',
      ]);
      expect(repository.closed).toBe(true);
    },
  );

  it('requires REDIS_URL so the cache cannot be left stale', async () => {
    const repository = new OperatorConfigFake();

    await expect(
      runSetIdentityConfigCommand({
        databaseUrl: 'postgres://unused',
        redisUrl: undefined,
        organizationId: 'org_acme',
        actorUsername: 'aihub-ops-alice',
        disableOnly: false,
        issuer: 'https://acme.edu',
        jwksUrl: 'https://acme.edu/jwks.json',
        repository,
      }),
    ).rejects.toThrow('REDIS_URL is required');
    expect(repository.closed).toBe(true);
  });
});
