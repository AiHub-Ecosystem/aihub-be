import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { ulid } from 'ulid';

import { AppError } from '@/common/errors/app-error';
import { PostgresOperatorOrganizationIdentityConfigRepository } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-operator-organization-identity-config.repository';
import { PostgresOrganizationIdentityConfigRepository } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-config.repository';
import { PostgresOrganizationIdentityIssuerReleaseRepository } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-issuer-release.repository';
import { jsonWebKeyThumbprint } from '@/modules/identity/public/operator-identity-config';
import type { PublicJsonWebKeySet } from '@/modules/identity/shared/domain/organization-identity-config';
import { createPostgresIdentityClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import { JWKS_STALE_WINDOW_MS } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { UserAssertionVerifier } from '@/modules/identity/user-assertions/application/user-assertion-verifier';
import { UserIdentityResolver } from '@/modules/identity/user-assertions/application/user-identity-resolver';
import { JoseUserAssertionCrypto } from '@/modules/identity/user-assertions/infrastructure/jose-user-assertion-crypto';
import { JwksKeyProvider } from '@/modules/identity/user-assertions/infrastructure/jwks/jwks-key-provider';
import { redisAnswers } from '../../tenant-isolation/fault-injection/fault-targets';
import { createTenantIsolationRedisClients } from '../../tenant-isolation/fixtures';

import type {
  LiveContext,
  RehearsalGroup,
  RestoredContext,
} from './security-journal-restore-rehearsal.fixture';

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
type IdentityKey = {
  readonly kid: string;
  readonly privateKey: KeyPair['privateKey'];
  readonly jwk: Record<string, unknown>;
  readonly jwks: PublicJsonWebKeySet;
};
type Case = {
  readonly id: string;
  readonly issuer: string;
  readonly url: string;
  readonly replacementUrl: string;
  readonly oldKey: IdentityKey;
  readonly newKey: IdentityKey;
};

const CACHE_HMAC_KEY = Buffer.alloc(32, 0x3c);
const state: {
  cases: Record<string, Case>;
  entryIds: Record<string, string>;
  cacheVersions: Record<string, string[]>;
  replayKeys: string[];
  signedAssertions: string[];
  eventIndex: number;
} = {
  cases: {},
  entryIds: {},
  cacheVersions: {},
  replayKeys: [],
  signedAssertions: [],
  eventIndex: 0,
};

function nextOccurredAt(): Date {
  const base = Date.parse('2026-12-20T09:01:00.000Z');
  const result = new Date(base + state.eventIndex * 1_000);
  state.eventIndex += 1;
  return result;
}

async function key(kid: string): Promise<IdentityKey> {
  const pair = await generateKeyPair('RS256', { extractable: true });
  const jwk = {
    ...(await exportJWK(pair.publicKey)),
    kid,
    alg: 'RS256',
    use: 'sig',
  };
  return {
    kid,
    privateKey: pair.privateKey,
    jwk,
    jwks: { keys: [jwk] },
  };
}

async function seedCase(
  live: LiveContext,
  name: string,
  issuer: string,
  options: {
    readonly jwksUrl?: string;
    readonly replacementUrl?: string;
    readonly version: string;
  },
): Promise<Case> {
  const id = `org_rehearsal_identity_${name}_${ulid()}`;
  const oldKey = await key(`${name}-k1`);
  const newKey = await key(`${name}-k2`);
  await live.database.pool.query(
    'INSERT INTO organizations (id, name) VALUES ($1, $1)',
    [id],
  );
  await live.database.pool.query(
    `INSERT INTO organization_identity_configs
       (organization_id, issuer, jwks_url, public_keys_jwks, allowed_algorithms,
        max_assertion_ttl_seconds, status, revision, jwks_cache_version, issuer_claimed)
     VALUES ($1, $2, $3, $4::jsonb, ARRAY['RS256'], 300, 'active', 7, $5, true)`,
    [
      id,
      issuer,
      options.jwksUrl ?? null,
      options.jwksUrl === undefined ? JSON.stringify(oldKey.jwks) : null,
      options.version,
    ],
  );
  const value = {
    id,
    issuer,
    url: options.jwksUrl ?? '',
    replacementUrl: options.replacementUrl ?? options.jwksUrl ?? '',
    oldKey,
    newKey,
  };
  state.cases[name] = value;
  return value;
}

async function withOperator<T>(
  live: LiveContext,
  run: (
    repository: PostgresOperatorOrganizationIdentityConfigRepository,
  ) => Promise<T>,
): Promise<T> {
  const client = createPostgresIdentityClient(live.database.connectionString);
  try {
    return await run(
      new PostgresOperatorOrganizationIdentityConfigRepository(client),
    );
  } finally {
    await client.close();
  }
}

async function setConfig(
  live: LiveContext,
  value: Case,
  identityKey: IdentityKey,
  jwksUrl: string | null,
  maxAssertionTtlSeconds = 300,
  issuer = value.issuer,
): Promise<void> {
  const thumbprint = jsonWebKeyThumbprint(identityKey.jwk);
  if (jwksUrl === null && thumbprint === undefined)
    throw new Error('generated RSA key has no thumbprint');
  const result = await withOperator(live, async (repository) =>
    repository.setForOperator({
      requestId: `req_${ulid()}`,
      occurredAt: nextOccurredAt(),
      actorUsername: live.actor,
      organizationId: value.id,
      issuer,
      jwksUrl,
      publicKeysJwks: jwksUrl === null ? identityKey.jwks : null,
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds,
      sourceKind: jwksUrl === null ? 'inline' : 'url',
      keyThumbprints:
        jwksUrl === null && thumbprint !== undefined ? [thumbprint] : [],
    }),
  );
  if (result.kind !== 'saved')
    throw new Error(`identity config set failed: ${result.kind}`);
}

async function seedJwksCache(
  organizationId: string,
  versions: readonly string[],
  jwks: PublicJsonWebKeySet,
): Promise<void> {
  const clients = createTenantIsolationRedisClients();
  const store = new RedisIdentityStore('', clients.identity, CACHE_HMAC_KEY);
  const now = Date.now();
  try {
    await redisAnswers(clients.raw);
    for (const version of versions) {
      const saved = await store.setJwks(organizationId, version, '0', {
        jwks,
        freshUntil: now + 5 * 60_000,
        staleUntil: now + JWKS_STALE_WINDOW_MS,
      });
      if (!saved) throw new Error('could not seed JWKS cache entry');
      const cached = await clients.raw.get(
        `aihub:v1:jwks:${organizationId}:${version}:0`,
      );
      if (cached === null)
        throw new Error('seeded JWKS cache entry could not be read back');
    }
  } finally {
    await store.onModuleDestroy();
  }
}

async function signedAssertion(
  value: Case,
  identityKey: IdentityKey,
  issuer = value.issuer,
): Promise<string> {
  const jti = ulid();
  state.replayKeys.push(
    `aihub:v1:user-assertion-replay:${value.id}:production:${jti}`,
  );
  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: identityKey.kid })
    .setIssuer(issuer)
    .setAudience('aihub')
    .setSubject(`rehearsal-${ulid()}`)
    .setIssuedAt()
    .setExpirationTime('2m')
    .setJti(jti)
    .sign(identityKey.privateKey);
  state.signedAssertions.push(assertion);
  return assertion;
}

async function observeGroup(
  restored: RestoredContext,
): Promise<Record<string, unknown>> {
  const clients = createTenantIsolationRedisClients();
  const store = new RedisIdentityStore('', clients.identity, CACHE_HMAC_KEY);
  const fetched: string[] = [];
  const cacheCase = requireCase('retired');
  const issuerACase = requireCase('issuerA');
  const provider = new JwksKeyProvider(
    store,
    async (url) => {
      fetched.push(url);
      const jwks =
        url === cacheCase.url
          ? cacheCase.oldKey.jwks
          : url === cacheCase.replacementUrl
            ? cacheCase.newKey.jwks
            : url === issuerACase.url
              ? issuerACase.oldKey.jwks
              : undefined;
      if (jwks === undefined) throw new Error('unexpected rehearsal JWKS URL');
      return new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    () => ({
      resolve4: async () => ['8.8.8.8'],
      resolve6: async () => [],
      cancel: () => undefined,
    }),
  );
  const resolver = new UserIdentityResolver(
    new PostgresOrganizationIdentityConfigRepository(restored.identity),
    new UserAssertionVerifier(provider, new JoseUserAssertionCrypto(), store),
  );
  const assertionResult = async (
    value: Case,
    identityKey: IdentityKey,
    issuer?: string,
  ): Promise<string> => {
    try {
      await resolver.resolve({
        organizationId: value.id,
        value: await signedAssertion(value, identityKey, issuer),
      });
      return 'accepted';
    } catch (error) {
      if (error instanceof AppError) return error.code;
      throw error;
    }
  };
  try {
    await redisAnswers(clients.raw);
    const beforeCacheFetches = fetched.length;
    const retiredCache = await assertionResult(cacheCase, cacheCase.oldKey);
    const cacheFetchesForRetiredKey = fetched.length - beforeCacheFetches;
    const cacheVersion = (
      await new PostgresOrganizationIdentityConfigRepository(
        restored.identity,
      ).findByOrganizationId(cacheCase.id)
    )?.jwksCacheVersion;
    if (cacheVersion === undefined)
      throw new Error('cache identity configuration is missing');
    const replacement =
      BigInt(cacheVersion) > 1_000_000n
        ? await assertionResult(cacheCase, cacheCase.newKey)
        : undefined;
    const issuerABeforeFetches = fetched.length;
    const issuerA = await assertionResult(issuerACase, issuerACase.oldKey);
    const issuerACacheFetches = fetched.length - issuerABeforeFetches;
    const result: Record<string, unknown> = {
      entryIds: state.entryIds,
      retired: await assertionPair(state.cases['retired']),
      disabled: await assertionResult(
        requireCase('disabled'),
        requireCase('disabled').oldKey,
      ),
      issuerA,
      issuerACacheFetches,
      issuerB: await assertionResult(
        requireCase('issuerB'),
        requireCase('issuerB').oldKey,
        requireCase('issuerA').issuer,
      ),
      untouched: await assertionResult(
        requireCase('untouched'),
        requireCase('untouched').oldKey,
      ),
      cache: {
        retired: retiredCache,
        cacheFetchesForRetiredKey,
        version: cacheVersion,
        ...(replacement === undefined ? {} : { replacement }),
      },
    };
    return result;
  } finally {
    await store.onModuleDestroy();
  }

  async function assertionPair(value: Case | undefined) {
    if (value === undefined) throw new Error('identity case missing');
    return {
      oldKey: await assertionResult(value, value.oldKey),
      newKey: await assertionResult(value, value.newKey),
    };
  }
}

function requireCase(name: string): Case {
  const value = state.cases[name];
  if (value === undefined) throw new Error(`identity case missing: ${name}`);
  return value;
}

async function recordIds(live: LiveContext): Promise<void> {
  const ids = Object.fromEntries(
    Object.entries(state.cases).map(([name, value]) => [name, value.id]),
  );
  const rows = await live.database.pool.query<{
    id: string;
    act: string;
    organization_id: string;
  }>(
    `SELECT id, act, organization_id FROM security_journal
     WHERE organization_id = ANY($1::text[])`,
    [Object.values(ids)],
  );
  const take = (key: string, act: string, organizationId: string): void => {
    const entry = rows.rows.find(
      (row) => row.act === act && row.organization_id === organizationId,
    );
    if (entry === undefined)
      throw new Error(`identity journal entry missing: ${key}`);
    state.entryIds[key] = entry.id;
  };
  take(
    'retired',
    'organization.identity_config_set',
    requireCase('retired').id,
  );
  take('cache', 'organization.identity_config_set', requireCase('cache').id);
  take(
    'disabled',
    'organization.identity_config_set',
    requireCase('disabled').id,
  );
  take(
    'issuerRelease',
    'organization.identity_issuer_released',
    requireCase('issuerA').id,
  );
  take(
    'issuerClaim',
    'organization.identity_config_set',
    requireCase('issuerB').id,
  );
}

async function performActs(live: LiveContext): Promise<void> {
  await setConfig(
    live,
    requireCase('retired'),
    requireCase('retired').newKey,
    null,
  );
  await setConfig(
    live,
    requireCase('cache'),
    requireCase('cache').newKey,
    requireCase('cache').replacementUrl,
  );
  const disabled = requireCase('disabled');
  const disabledResult = await withOperator(live, async (repository) =>
    repository.disableForOperator({
      requestId: `req_${ulid()}`,
      occurredAt: nextOccurredAt(),
      actorUsername: live.actor,
      organizationId: disabled.id,
    }),
  );
  if (disabledResult.kind !== 'disabled')
    throw new Error('identity disable failed');
  const issuerA = requireCase('issuerA');
  const issuerReleaseClient = createPostgresIdentityClient(
    live.database.connectionString,
  );
  try {
    const release =
      await new PostgresOrganizationIdentityIssuerReleaseRepository(
        issuerReleaseClient,
      ).releaseIssuer({
        organizationId: issuerA.id,
        actorUsername: live.actor,
        requestId: `req_${ulid()}`,
        occurredAt: nextOccurredAt(),
      });
    if (release.kind !== 'released')
      throw new Error(`issuer release failed: ${release.kind}`);
  } finally {
    await issuerReleaseClient.close();
  }
  const issuerALiveConfig = await live.database.pool.query<{
    jwks_cache_version: string;
  }>(
    'SELECT jwks_cache_version FROM organization_identity_configs WHERE organization_id = $1',
    [issuerA.id],
  );
  const issuerALiveVersion = issuerALiveConfig.rows[0]?.jwks_cache_version;
  if (issuerALiveVersion === undefined)
    throw new Error('issuer A live configuration version missing');
  const issuerB = requireCase('issuerB');
  await setConfig(live, issuerB, issuerB.oldKey, null, 300, issuerA.issuer);
  const cache = requireCase('cache');

  const cacheVersions = await live.database.pool.query<{
    jwks_cache_version: string;
  }>(
    'SELECT jwks_cache_version FROM organization_identity_configs WHERE organization_id = $1',
    [cache.id],
  );
  const journaledVersion = cacheVersions.rows[0]?.jwks_cache_version;
  if (journaledVersion === undefined)
    throw new Error('cache config version missing');
  const baseVersion = 40n;
  const larger =
    baseVersion > BigInt(journaledVersion)
      ? baseVersion
      : BigInt(journaledVersion);
  const versions = [String(baseVersion), journaledVersion];
  for (let increment = 1n; increment <= 5n; increment += 1n)
    versions.push(String(larger + increment));
  state.cacheVersions['cache'] = [...new Set(versions)];
  state.cacheVersions['disabled'] = ['70'];
  state.cacheVersions['issuerA'] = ['20', issuerALiveVersion];
  await seedJwksCache(
    cache.id,
    state.cacheVersions['cache'] ?? [],
    cache.oldKey.jwks,
  );
  await seedJwksCache(
    disabled.id,
    state.cacheVersions['disabled'] ?? [],
    disabled.oldKey.jwks,
  );
  await seedJwksCache(
    issuerA.id,
    state.cacheVersions['issuerA'] ?? [],
    issuerA.oldKey.jwks,
  );
  await recordIds(live);
}

export const identityRehearsalGroup: RehearsalGroup = {
  sensitiveValues: () =>
    Object.values(state.cases).flatMap((value) => [
      value.oldKey.kid,
      value.newKey.kid,
      ...state.signedAssertions,
    ]),
  async seed(live) {
    await seedCase(live, 'retired', 'https://retired.identity.rehearsal.test', {
      version: '40',
    });
    await seedCase(live, 'cache', 'https://cache.identity.rehearsal.test', {
      jwksUrl: 'https://cache.identity.rehearsal.test/old-keys',
      replacementUrl: 'https://cache.identity.rehearsal.test/new-keys',
      version: '40',
    });
    await seedCase(
      live,
      'disabled',
      'https://disabled.identity.rehearsal.test',
      {
        jwksUrl: 'https://disabled.identity.rehearsal.test/keys',
        version: '70',
      },
    );
    await seedCase(live, 'issuerA', 'https://shared.identity.rehearsal.test', {
      jwksUrl: 'https://shared.identity.rehearsal.test/keys',
      version: '20',
    });
    await seedCase(live, 'issuerB', 'https://b.identity.rehearsal.test', {
      version: '30',
    });
    await seedCase(
      live,
      'untouched',
      'https://untouched.identity.rehearsal.test',
      { version: '50' },
    );
  },
  async perform(live) {
    await performActs(live);
  },
  async observe(restored) {
    return await observeGroup(restored);
  },
  async cleanup() {
    const clients = createTenantIsolationRedisClients();
    const redis = clients.raw;
    try {
      await redisAnswers(redis);
      if (state.replayKeys.length > 0) await redis.del(...state.replayKeys);
      for (const name of ['cache', 'disabled', 'issuerA']) {
        const value = state.cases[name];
        if (value === undefined) continue;
        const versions = state.cacheVersions[name] ?? [];
        const futureVersion =
          name === 'cache'
            ? String(
                BigInt(state.cacheVersions['cache']?.[1] ?? '0') + 1_000_000n,
              )
            : undefined;
        const keys = [
          ...[
            ...versions,
            ...(futureVersion === undefined ? [] : [futureVersion]),
          ].map((version) => `aihub:v1:jwks:${value.id}:${version}:0`),
          `aihub:v1:jwks-generation:${value.id}`,
          `aihub:v1:jwks-refresh:${value.id}`,
        ];
        if (keys.length > 0) await redis.del(...keys);
      }
    } finally {
      await redis.quit().catch(() => redis.disconnect());
    }
  },
};
