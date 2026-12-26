import {
  TEST_RSA_1024_MODULUS,
  TEST_RSA_2048_MODULUS,
  TEST_RSA_2048_MODULUS_ALT,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  FakeRedis,
  createKeylessStore,
  createStore,
  redisUnavailableCount,
} from '../../../../../../test/support/identity/redis-identity.store.spec-support';

describe('RedisIdentityStore', () => {
  it('drops an authenticated cached JWKS that contains a pre-existing weak RSA key', async () => {
    const redis = new FakeRedis();
    const writer = createStore(redis);
    const cacheKey = 'aihub:v1:jwks:org_legacy:1:0';

    await writer.setJwks('org_legacy', '1', '0', {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_1024_MODULUS, e: 'AQAB' }] },
      freshUntil: Date.now() + 60_000,
      staleUntil: Date.now() + 120_000,
    });
    const reader = createStore(redis);

    await expect(reader.getJwks('org_legacy', '1')).resolves.toEqual({
      generation: '0',
    });
    expect(redis.values.has(cacheKey)).toBe(false);
  });

  it('stores JWKS metadata for the stale-cache window and gates refreshes per organization', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const entry = {
      jwks: {
        keys: [
          {
            kty: 'RSA',
            n: TEST_RSA_2048_MODULUS,
            e: 'AQAB',
            alg: 'RS256',
          },
        ],
      },
      freshUntil: Date.now() + 15 * 60 * 1_000,
      staleUntil: Date.now() + 24 * 60 * 60 * 1_000,
    };

    await store.setJwks('org_acme', '1', '0', entry);

    await expect(store.getJwks('org_acme', '1')).resolves.toMatchObject({
      generation: '0',
      entry,
      freshUntilElapsed: expect.any(Number) as unknown,
    });
    expect(redis.expirations.get('aihub:v1:jwks:org_acme:1:0')).toBeGreaterThan(
      86_390,
    );
    const firstLease = await store.tryAcquireRefresh('org_acme');
    expect(firstLease.acquired).toBe(true);
    // Same process reacquiring its own live lease succeeds with the same token.
    await expect(store.tryAcquireRefresh('org_acme')).resolves.toMatchObject({
      acquired: true,
      available: true,
      ownerToken: firstLease.ownerToken,
    });
    expect(redis.expirations.get('aihub:v1:jwks-refresh:org_acme')).toBe(300);
  });

  it('accepts a publication only from the current refresh owner', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const entry = {
      jwks: {
        keys: [
          {
            kty: 'RSA',
            n: TEST_RSA_2048_MODULUS_ALT,
            e: 'AQAB',
            alg: 'RS256',
          },
        ],
      },
      freshUntil: Date.now() + 60_000,
      staleUntil: Date.now() + 120_000,
    };
    const lease = await store.tryAcquireRefresh('org_fence');
    if (lease.ownerToken === undefined) throw new Error('missing owner');

    await expect(
      store.setJwks('org_fence', '1', '0', entry, {
        ownerToken: 'stale-owner',
      }),
    ).resolves.toBe(false);
    expect(redis.values.has('aihub:v1:jwks:org_fence:1:0')).toBe(false);
    await expect(store.getJwks('org_fence', '1')).resolves.toEqual({
      generation: '0',
    });

    await expect(
      store.setJwks('org_fence', '1', '0', entry, {
        ownerToken: lease.ownerToken,
      }),
    ).resolves.toBe(true);
    await expect(store.getJwks('org_fence', '1')).resolves.toMatchObject({
      generation: '0',
      entry,
    });
  });

  it('does not keep a fenced-out publication in the local tier', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    redis.values.set('aihub:v1:jwks-refresh:org_fence', 'newer-owner');

    await expect(
      store.setJwks(
        'org_fence',
        '1',
        '0',
        {
          jwks: {
            keys: [
              {
                kty: 'RSA',
                n: TEST_RSA_2048_MODULUS,
                e: 'AQAB',
                alg: 'RS256',
              },
            ],
          },
          freshUntil: Date.now() + 60_000,
          staleUntil: Date.now() + 120_000,
        },
        { ownerToken: 'stale-owner' },
      ),
    ).resolves.toBe(false);

    redis.failReads = true;
    await expect(store.getJwks('org_fence', '1')).resolves.toEqual({
      generation: '0',
    });
  });

  it('keeps a freshly fetched set locally when the write and ownership read-back both fail', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const lease = await store.tryAcquireRefresh('org_fence');
    if (lease.ownerToken === undefined) throw new Error('missing owner');
    redis.failWrites = true;
    redis.failReads = true;

    await expect(
      store.setJwks(
        'org_fence',
        '1',
        '0',
        {
          jwks: {
            keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
          },
          freshUntil: Date.now() + 60_000,
          staleUntil: Date.now() + 120_000,
        },
        { ownerToken: lease.ownerToken },
      ),
    ).resolves.toBe(true);
    await expect(store.getJwks('org_fence', '1')).resolves.toMatchObject({
      entry: { jwks: { keys: [{ n: TEST_RSA_2048_MODULUS }] } },
    });
  });

  it('does not publish an old generation even while its lease remains current', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const lease = await store.tryAcquireRefresh('org_fence');
    if (lease.ownerToken === undefined) throw new Error('missing owner');
    await store.deleteJwks('org_fence', '1');
    await expect(
      store.setJwks(
        'org_fence',
        '1',
        '0',
        {
          jwks: {
            keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS_ALT, e: 'AQAB' }],
          },
          freshUntil: Date.now() + 1_000,
          staleUntil: Date.now() + 2_000,
        },
        { ownerToken: lease.ownerToken },
      ),
    ).resolves.toBe(false);
    redis.failReads = true;
    await expect(store.getJwks('org_fence', '1')).resolves.toEqual({
      generation: '0',
    });
  });

  it('uses process-local JWKS refresh admission without the integrity key', async () => {
    const redis = new FakeRedis();
    const store = createKeylessStore(redis);

    await expect(store.tryAcquireRefresh('org_acme')).resolves.toMatchObject({
      acquired: true,
      available: false,
      ownerToken: expect.any(String) as unknown,
    });
    expect(redis.values.has('aihub:v1:jwks-refresh:org_acme')).toBe(false);
  });

  it('uses the last-good JWKS locally when Redis is unavailable, bound to config version', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const entry = {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    };
    await store.setJwks('org_local', '7', '0', entry);
    redis.failReads = true;

    await expect(store.getJwks('org_local', '7')).resolves.toMatchObject({
      generation: '0',
      entry,
      freshUntilElapsed: expect.any(Number) as unknown,
    });
    await expect(store.getJwks('org_local', '8')).resolves.toEqual({
      generation: '0',
    });
  });

  it('does not serve invalidated local JWKS after Redis becomes unavailable', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    await store.setJwks('org_local', '7', '0', {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    });
    redis.values.set('aihub:v1:jwks-generation:org_local', '1');

    await expect(store.getJwks('org_local', '7')).resolves.toEqual({
      generation: '1',
    });
    redis.failReads = true;

    await expect(store.getJwks('org_local', '7')).resolves.toEqual({
      generation: '0',
    });
  });

  it('keeps a JWKS it could not write over the older Redis entry until a write succeeds', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const peer = createStore(redis);
    const entryWith = (n: string) => ({
      jwks: { keys: [{ kty: 'RSA', n, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    });
    const before = await redisUnavailableCount('jwks_cache');
    await store.setJwks(
      'org_rotate',
      '1',
      '0',
      entryWith(TEST_RSA_2048_MODULUS),
    );

    redis.failWrites = true;
    const refreshed = entryWith(TEST_RSA_2048_MODULUS_ALT);
    await expect(
      store.setJwks('org_rotate', '1', '0', refreshed),
    ).resolves.toBe(true);

    await expect(store.getJwks('org_rotate', '1')).resolves.toMatchObject({
      generation: '0',
      entry: refreshed,
    });
    // A successful read of the older Redis entry must not clear it either.
    await expect(store.getJwks('org_rotate', '1')).resolves.toMatchObject({
      entry: { jwks: { keys: [{ n: TEST_RSA_2048_MODULUS_ALT }] } },
    });
    expect(await redisUnavailableCount('jwks_cache')).toBe(before + 1);
    await expect(store.getJwks('org_other', '1')).resolves.toEqual({
      generation: '0',
    });
    await expect(store.getJwks('org_rotate', '2')).resolves.toEqual({
      generation: '0',
    });
    await expect(peer.getJwks('org_rotate', '1')).resolves.toMatchObject({
      entry: { jwks: { keys: [{ n: TEST_RSA_2048_MODULUS }] } },
    });

    // Once a write lands, Redis is authoritative again, including a peer's.
    redis.failWrites = false;
    await store.setJwks(
      'org_rotate',
      '1',
      '0',
      entryWith(TEST_RSA_2048_MODULUS),
    );
    await peer.setJwks(
      'org_rotate',
      '1',
      '0',
      entryWith(TEST_RSA_2048_MODULUS_ALT),
    );
    await expect(store.getJwks('org_rotate', '1')).resolves.toMatchObject({
      entry: { jwks: { keys: [{ n: TEST_RSA_2048_MODULUS_ALT }] } },
    });
  });

  it('serves the newest JWKS while its Redis write is still in flight', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const entryWith = (n: string) => ({
      jwks: { keys: [{ kty: 'RSA', n, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    });
    await store.setJwks('org_rotate', '1', '0', entryWith('old'));
    redis.failWrites = true;
    await store.setJwks('org_rotate', '1', '0', entryWith('first'));

    let failWrite: (error: Error) => void = () => undefined;
    jest.spyOn(redis, 'set').mockImplementationOnce(
      () =>
        new Promise((_settle, reject) => {
          failWrite = reject;
        }),
    );
    const write = store.setJwks('org_rotate', '1', '0', entryWith('second'));

    await expect(store.getJwks('org_rotate', '1')).resolves.toMatchObject({
      entry: { jwks: { keys: [{ n: 'second' }] } },
    });
    failWrite(new Error('redis down'));
    await write;
    await expect(store.getJwks('org_rotate', '1')).resolves.toMatchObject({
      entry: { jwks: { keys: [{ n: 'second' }] } },
    });
  });

  it('drops an unwritten JWKS once the generation advances', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const entry = {
      jwks: {
        keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS_ALT, e: 'AQAB' }],
      },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    };
    redis.failWrites = true;
    await store.setJwks('org_rotate', '1', '0', entry);
    redis.values.set('aihub:v1:jwks-generation:org_rotate', '1');

    await expect(store.getJwks('org_rotate', '1')).resolves.toEqual({
      generation: '1',
    });
  });

  it('confirms JWKS cache deletion for an Organization', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    await store.setJwks('org_acme', '2', '0', {
      jwks: { keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }] },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 2_000,
    });

    await store.deleteJwks('org_acme', '2');

    await expect(store.getJwks('org_acme', '2')).resolves.toEqual({
      generation: '1',
    });
    expect(redis.values.get('aihub:v1:jwks-generation:org_acme')).toBe('1');
  });

  it('rejects a replayed JWKS after the durable config version advances', async () => {
    const redis = new FakeRedis();
    const store = createStore(redis);
    const organizationId = 'org_replay';
    const oldKey = 'aihub:v1:jwks:org_replay:1:0';
    const currentKey = 'aihub:v1:jwks:org_replay:2:0';
    const generationKey = 'aihub:v1:jwks-generation:org_replay';
    await store.setJwks(organizationId, '1', '0', {
      jwks: {
        keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS_ALT, e: 'AQAB' }],
      },
      freshUntil: Date.now() + 1_000,
      staleUntil: Date.now() + 60_000,
    });
    const captured = redis.values.get(oldKey);
    if (captured === undefined) {
      throw new Error('JWKS cache entry was not written');
    }

    await store.deleteJwks(organizationId, '2');

    // Model a Redis writer restoring both the old generation and signed entry.
    redis.values.set(generationKey, '0');
    redis.values.set(oldKey, captured);
    redis.values.set(currentKey, captured);

    await expect(store.getJwks(organizationId, '2')).resolves.toEqual({
      generation: '0',
    });
    expect(redis.values.has(currentKey)).toBe(false);
  });
});
