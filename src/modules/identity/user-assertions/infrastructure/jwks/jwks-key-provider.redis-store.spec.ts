import type { OrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { JWKS_CACHE_FENCED_SET_SCRIPT } from '@/modules/identity/shared/infrastructure/cache/redis-organization-identity-config.store';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import { JwksKeyProvider } from './jwks-key-provider';

// #2111: the real cache adapter and provider together, so a swallowed Redis
// write is exercised the way production settles it.

const HOUR_MS = 60 * 60 * 1_000;

/** Reads and the refresh lock work; JWKS entry writes fail on demand. */
class JwksWriteFailingRedis implements RedisIdentityClient {
  private readonly values = new Map<string, { value: string; until: number }>();
  failJwksWrites = false;
  private wroteJwks: () => void = () => undefined;

  /** Resolves when the adapter next attempts a JWKS entry write. */
  nextJwksWrite(): Promise<void> {
    return new Promise((attempted) => {
      this.wroteJwks = attempted;
    });
  }

  get(key: string): Promise<string | null> {
    const stored = this.values.get(key);
    if (stored === undefined || stored.until <= Date.now()) {
      this.values.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve(stored.value);
  }

  mget(...keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map((key) => this.get(key)));
  }

  pttl(key: string): Promise<number> {
    const stored = this.values.get(key);
    return Promise.resolve(
      stored === undefined ? -2 : Math.max(-2, stored.until - Date.now()),
    );
  }

  set(
    key: string,
    value: string,
    _mode: 'EX',
    seconds: number,
    condition?: 'NX',
  ): Promise<unknown> {
    if (key.startsWith('aihub:v1:jwks:')) {
      this.wroteJwks();
      if (this.failJwksWrites) return Promise.reject(new Error('redis down'));
    }
    const existing = this.values.get(key);
    if (
      condition === 'NX' &&
      existing !== undefined &&
      existing.until > Date.now()
    )
      return Promise.resolve(null);
    this.values.set(key, { value, until: Date.now() + seconds * 1_000 });
    return Promise.resolve('OK');
  }

  del(...keys: string[]): Promise<number> {
    return Promise.resolve(
      keys.filter((key) => this.values.delete(key)).length,
    );
  }

  incr(key: string): Promise<number> {
    const next = Number(this.values.get(key)?.value ?? '0') + 1;
    this.values.set(key, { value: String(next), until: Infinity });
    return Promise.resolve(next);
  }

  eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (script !== JWKS_CACHE_FENCED_SET_SCRIPT || numberOfKeys !== 3)
      throw new Error('unexpected script');
    this.wroteJwks();
    if (this.failJwksWrites) return Promise.reject(new Error('redis down'));
    const [lockKey, cacheKey, generationKey, token, serialized] =
      args.map(String);
    const deadline = Number(args[5]);
    const lock = this.values.get(lockKey ?? '');
    if (
      lock === undefined ||
      lock.value !== token ||
      lock.until <= Date.now() ||
      (this.values.get(generationKey ?? '')?.value ?? '0') !==
        String(args[6]) ||
      deadline <= Date.now()
    )
      return Promise.resolve(0);
    this.values.set(cacheKey ?? '', {
      value: serialized ?? '',
      until: deadline,
    });
    return Promise.resolve(1);
  }

  expire(): Promise<number> {
    return Promise.resolve(1);
  }

  quit(): Promise<unknown> {
    return Promise.resolve('OK');
  }
}

const config: OrganizationIdentityConfig = {
  organizationId: 'org_acme',
  issuer: 'https://acme.edu',
  jwksUrl: 'https://id.acme.edu/.well-known/jwks.json',
  publicKeysJwks: null,
  allowedAlgorithms: ['RS256'],
  maxAssertionTtlSeconds: 300,
  status: 'active',
};

function keySet(kid: string) {
  return {
    keys: [
      {
        kty: 'RSA',
        n: TEST_RSA_2048_MODULUS,
        e: 'AQAB',
        alg: 'RS256',
        kid,
      },
    ],
  };
}

function kids(jwks: { keys: readonly { kid?: string }[] }): string[] {
  return jwks.keys.map((key) => key.kid ?? '');
}

const HMAC_KEY = Buffer.alloc(32, 9);

function harness() {
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  const redis = new JwksWriteFailingRedis();
  const store = new RedisIdentityStore('', redis, HMAC_KEY);
  const peer = new RedisIdentityStore('', redis, HMAC_KEY);
  let idp: string | undefined = 'new';
  const provider = new JwksKeyProvider(
    store,
    async () => {
      if (idp === undefined) throw new Error('identity provider down');
      return new Response(JSON.stringify(keySet(idp)));
    },
    () => ({
      resolve4: async () => ['8.8.8.8'],
      resolve6: async () => [],
      cancel: () => undefined,
    }),
    () => clock,
  );
  return {
    redis,
    store,
    peer,
    provider,
    serveKid: (kid: string | undefined) => {
      idp = kid;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    /** A peer process cached this keyset in Redis `ageMs` ago. */
    seedPeer: (kid: string, ageMs: number) =>
      peer.setJwks('org_acme', '1', '0', {
        jwks: keySet(kid),
        freshUntil: clock - ageMs + 15 * 60 * 1_000,
        staleUntil: clock - ageMs + 24 * HOUR_MS,
      }),
  };
}

const resolve = (
  provider: JwksKeyProvider,
  input: { organizationId?: string; config?: OrganizationIdentityConfig } = {},
) =>
  provider
    .resolve({
      organizationId: input.organizationId ?? 'org_acme',
      config: input.config ?? config,
    })
    .then(kids);

const forceRefresh = (provider: JwksKeyProvider) =>
  provider
    .resolve({
      organizationId: 'org_acme',
      config,
      forceRefresh: true,
      rejectOnRefreshFailure: true,
    })
    .then(kids);

/** The write was attempted; one macrotask turn lets the adapter settle it. */
async function settled(write: Promise<void>): Promise<void> {
  await write;
  await new Promise((turn) => setImmediate(turn));
}

describe('JwksKeyProvider over RedisIdentityStore when a JWKS write fails', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps a forced refresh usable while Redis still returns the older keyset', async () => {
    const { redis, provider, seedPeer } = harness();
    await seedPeer('old', 0);
    redis.failJwksWrites = true;

    await expect(forceRefresh(provider)).resolves.toEqual(['new']);
    await expect(resolve(provider)).resolves.toEqual(['new']);
    await expect(resolve(provider)).resolves.toEqual(['new']);
  });

  it('keeps background refreshes usable across repeated write failures, then recovers', async () => {
    const { redis, provider, serveKid, advance, seedPeer } = harness();
    await seedPeer('old', 20 * 60 * 1_000);
    redis.failJwksWrites = true;

    const firstWrite = redis.nextJwksWrite();
    await expect(resolve(provider)).resolves.toEqual(['old']);
    await settled(firstWrite);
    await expect(resolve(provider)).resolves.toEqual(['new']);

    advance(16 * 60 * 1_000);
    serveKid('newer');
    const secondWrite = redis.nextJwksWrite();
    await expect(resolve(provider)).resolves.toEqual(['new']);
    await settled(secondWrite);
    await expect(resolve(provider)).resolves.toEqual(['newer']);

    redis.failJwksWrites = false;
    advance(16 * 60 * 1_000);
    serveKid('newest');
    const recoveryWrite = redis.nextJwksWrite();
    await expect(resolve(provider)).resolves.toEqual(['newer']);
    await settled(recoveryWrite);
    await expect(resolve(provider)).resolves.toEqual(['newest']);

    // Recovered: Redis is authoritative again, so a peer's later write wins.
    await seedPeer('peer', 0);
    await expect(resolve(provider)).resolves.toEqual(['peer']);
  });

  it('stops serving an unwritten keyset at its stale deadline', async () => {
    const { redis, provider, serveKid, advance } = harness();
    redis.failJwksWrites = true;
    await expect(resolve(provider)).resolves.toEqual(['new']);

    serveKid(undefined);
    advance(25 * HOUR_MS);

    await expect(resolve(provider)).rejects.toMatchObject({ httpStatus: 503 });
  });

  it('keeps an unwritten keyset to its Organization and configuration version', async () => {
    const { redis, provider, serveKid } = harness();
    redis.failJwksWrites = true;
    await expect(resolve(provider)).resolves.toEqual(['new']);

    serveKid(undefined);
    await expect(
      resolve(provider, {
        organizationId: 'org_other',
        config: { ...config, organizationId: 'org_other' },
      }),
    ).rejects.toMatchObject({ httpStatus: 503 });
    await expect(
      resolve(provider, { config: { ...config, jwksCacheVersion: '2' } }),
    ).rejects.toMatchObject({ httpStatus: 503 });
  });

  it('does not trust an unwritten keyset after another process invalidates it', async () => {
    const { redis, peer, provider, serveKid } = harness();
    redis.failJwksWrites = true;
    await expect(resolve(provider)).resolves.toEqual(['new']);

    await peer.deleteJwks('org_acme', '1');
    serveKid(undefined);

    await expect(resolve(provider)).rejects.toMatchObject({ httpStatus: 503 });
  });
});
