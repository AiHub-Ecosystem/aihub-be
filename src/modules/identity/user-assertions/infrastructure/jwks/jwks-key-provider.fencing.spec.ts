import { JWKS_CACHE_FENCED_SET_SCRIPT } from '@/modules/identity/shared/infrastructure/cache/redis-organization-identity-config.store';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';
import { FakeIdentityRedis } from '@/modules/identity/testing/api-key-cache-fence.spec-support';
import {
  TEST_RSA_2048_MODULUS,
  deferred,
  publicLookup,
  remoteConfig,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import { JwksKeyProvider } from './jwks-key-provider';

class JwksRedis extends FakeIdentityRedis {
  constructor() {
    super({ invalidateScript: '', fencedSetScript: '' });
  }

  override async eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (script !== JWKS_CACHE_FENCED_SET_SCRIPT || numberOfKeys !== 3)
      throw new Error('unexpected script');
    if (this.failWrites) throw new Error('redis down');
    const [
      lockKey = '',
      key = '',
      generationKey = '',
      token = '',
      serialized = '',
    ] = args.map(String);
    const deadline = Number(args[5]);
    // No await between the decision and write, just as the Redis script is atomic.
    const leaseExpiry = this.expiresAt.get(lockKey) ?? Infinity;
    if (
      this.values.get(lockKey) !== token ||
      leaseExpiry <= Date.now() ||
      (this.values.get(generationKey) ?? '0') !== String(args[6]) ||
      deadline <= Date.now()
    )
      return 0;
    this.values.set(key, serialized);
    this.expiresAt.set(key, deadline);
    return 1;
  }
}

const keys = (kid: string) => ({
  keys: [
    {
      kty: 'RSA',
      n: TEST_RSA_2048_MODULUS,
      e: 'AQAB',
      alg: 'RS256',
      kid,
    },
  ],
});
const HMAC = Buffer.alloc(32, 8);

function harness() {
  let wall = Date.parse('2026-12-01T00:00:00Z');
  let elapsed = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => wall);
  jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
  jest.spyOn(Math, 'random').mockReturnValue(0.999_999_999);
  const redis = new JwksRedis();
  const store = new RedisIdentityStore('', redis, HMAC);
  const peer = new RedisIdentityStore('', redis, HMAC);
  const resolve = (provider: JwksKeyProvider) =>
    provider.resolve({ organizationId: 'org_acme', config: remoteConfig });
  return {
    redis,
    store,
    peer,
    resolve,
    advance(ms: number) {
      wall += ms;
      elapsed += ms;
    },
    rollback(ms: number) {
      wall -= ms;
    },
    wall: () => wall,
    elapsed: () => elapsed,
  };
}

describe('JWKS publication across real cache adapters', () => {
  afterEach(() => jest.restoreAllMocks());

  it('publishes a cold load under a lease another process still holds', async () => {
    const h = harness();
    const peerLease = await h.peer.tryAcquireRefresh('org_acme');
    expect(peerLease.acquired).toBe(true);
    const provider = new JwksKeyProvider(
      h.store,
      async () => new Response(JSON.stringify(keys('cold'))),
      publicLookup(),
    );

    await expect(h.resolve(provider)).resolves.toEqual(keys('cold'));
    await expect(h.peer.getJwks('org_acme', '1')).resolves.toMatchObject({
      entry: { jwks: keys('cold') },
    });
  });

  it('rejects a forged cached JWKS and still loads the real set under a held lease', async () => {
    const h = harness();
    await h.peer.tryAcquireRefresh('org_acme');
    h.redis.values.set(
      'aihub:v1:jwks:org_acme:1:0',
      JSON.stringify({
        jwks: keys('forged'),
        freshUntil: h.wall() + 60_000,
        staleUntil: h.wall() + 120_000,
      }),
    );
    h.redis.expiresAt.set('aihub:v1:jwks:org_acme:1:0', h.wall() + 120_000);
    const provider = new JwksKeyProvider(
      h.store,
      async () => new Response(JSON.stringify(keys('real'))),
      publicLookup(),
    );

    await expect(h.resolve(provider)).resolves.toEqual(keys('real'));
    await expect(
      provider.resolve({
        organizationId: 'org_acme',
        config: remoteConfig,
        forceRefresh: true,
      }),
    ).resolves.toEqual(keys('real'));
  });

  it('fences a lease-expired fetch from shared, local, and waiting request results', async () => {
    const h = harness();
    const started = deferred<void>();
    const release = deferred<void>();
    const a = new JwksKeyProvider(
      h.store,
      async () => {
        started.resolve();
        await release.promise;
        return new Response(JSON.stringify(keys('old')));
      },
      publicLookup(),
    );
    const b = new JwksKeyProvider(
      h.peer,
      async () => new Response(JSON.stringify(keys('new'))),
      publicLookup(),
    );
    const first = h.resolve(a);
    await started.promise;
    const waiter = h.resolve(a);
    h.advance(300_001);
    await expect(h.resolve(b)).resolves.toEqual(keys('new'));
    release.resolve();
    await expect(first).resolves.toEqual(keys('new'));
    await expect(waiter).resolves.toEqual(keys('new'));
    h.redis.failReads = true;
    await expect(h.store.getJwks('org_acme', '1')).resolves.toMatchObject({
      entry: { jwks: keys('new') },
    });
  });

  it('cannot resurrect a fetch after observed invalidation, bounded-state eviction, then outage', async () => {
    const h = harness();
    const started = deferred<void>();
    const release = deferred<void>();
    const provider = new JwksKeyProvider(
      h.store,
      async () => {
        started.resolve();
        await release.promise;
        return new Response(JSON.stringify(keys('old')));
      },
      publicLookup(),
    );
    const result = h.resolve(provider);
    // Observe the rejection before releasing the I/O to keep failures observable.
    const settled = result.then(
      () => undefined,
      (error: unknown) => error,
    );
    await started.promise;
    await h.peer.deleteJwks('org_acme', '1');
    await expect(h.store.getJwks('org_acme', '1')).resolves.toEqual({
      generation: '1',
    });
    for (let i = 0; i < 129; i += 1) await h.store.getJwks(`org_${i}`, '1');
    h.redis.failReads = true;
    h.redis.failWrites = true;
    release.resolve();
    await expect(settled).resolves.toMatchObject({ httpStatus: 503 });
    expect((await h.store.getJwks('org_acme', '1')).entry).toBeUndefined();
  });

  it('keeps source deadlines through a delayed Redis command and wall rollback', async () => {
    const h = harness();
    const lease = await h.store.tryAcquireRefresh('org_acme');
    if (lease.ownerToken === undefined) throw new Error('missing owner');
    const entry = {
      jwks: keys('fetched'),
      freshUntil: h.wall() + 10_000,
      staleUntil: h.wall() + 100_000,
    };
    const run = h.redis.eval.bind(h.redis);
    const started = deferred<void>();
    const release = deferred<void>();
    jest.spyOn(h.redis, 'eval').mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      return run(...args);
    });
    const write = h.store.setJwks('org_acme', '1', '0', entry, {
      ownerToken: lease.ownerToken,
      freshUntilElapsed: 10_000,
      staleUntilElapsed: 100_000,
    });
    await started.promise;
    h.advance(40_000);
    h.rollback(30_000);
    release.resolve();
    await expect(write).resolves.toBe(true);
    const snapshot = await h.store.getJwks('org_acme', '1');
    expect(snapshot.freshUntilElapsed).toBeLessThanOrEqual(10_000);
    expect(h.redis.expiresAt.get('aihub:v1:jwks:org_acme:1:0')).toBe(
      entry.staleUntil,
    );
    // Even eviction of the remembered entry cannot restart its wall-clock window.
    for (let i = 0; i < 129; i += 1) await h.store.getJwks(`org_${i}`, '1');
    h.advance(60_001);
    h.rollback(60_001);
    h.redis.expiresAt.set('aihub:v1:jwks:org_acme:1:0', h.wall() + 1_000_000);
    expect((await h.store.getJwks('org_acme', '1')).entry).toBeUndefined();
  });

  it('rejects a new write carrying an already-observed old generation', async () => {
    const h = harness();
    await h.store.getJwks('org_acme', '1');
    await h.peer.deleteJwks('org_acme', '1');
    await h.store.getJwks('org_acme', '1');
    h.redis.failWrites = true;
    const lease = await h.store.tryAcquireRefresh('org_acme');
    if (lease.ownerToken === undefined) throw new Error('missing owner');
    await expect(
      h.store.setJwks(
        'org_acme',
        '1',
        '0',
        {
          jwks: keys('old'),
          freshUntil: h.wall() + 1_000,
          staleUntil: h.wall() + 2_000,
        },
        { ownerToken: lease.ownerToken },
      ),
    ).resolves.toBe(false);
  });
});
