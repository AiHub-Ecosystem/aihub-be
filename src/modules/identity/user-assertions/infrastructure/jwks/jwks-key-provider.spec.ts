import {
  FakeCache,
  configWithUrl,
  gatedJwksFetch,
  jwks,
  publicLookup,
  remoteConfig,
  resolveDuringFetch,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import type { JwksRefreshLock } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { JWKS_REFRESH_COOLDOWN_MS, JwksKeyProvider } from './jwks-key-provider';
function gatedProvider(cache: FakeCache) {
  const fetch = gatedJwksFetch();
  let fetchCount = 0;
  const provider = new JwksKeyProvider(
    cache,
    async () => {
      fetchCount += 1;
      return fetch.fetch();
    },
    publicLookup(),
  );
  return { fetch, fetchCount: () => fetchCount, provider };
}

/**
 * An IP-literal JWKS URL is refused on the address itself, so the provider must
 * never reach the DNS resolver or the network. A literal host is the one path
 * where the production resolver is the code under test rather than an injected
 * fake, which is why these cases pass a resolver that fails loudly if called.
 *
 * The refusal keeps its own code, `IDENTITY_JWKS_URL_UNSAFE`: an address that is
 * private or reserved is a configuration decision, not a provider outage, and
 * must not be reported as one. What matters here is that the fetch never
 * happens.
 */
describe('JwksKeyProvider address safety on a literal host', () => {
  it.each([
    ['IPv4 literal', 'https://127.0.0.1/keys'],
    ['bracketed IPv6 literal', 'https://[::1]/keys'],
    ['IPv4-mapped IPv6 private address', 'https://[::ffff:127.0.0.1]/keys'],
  ])(
    'refuses a JWKS URL whose host is a private %s',
    async (_name, jwksUrl) => {
      const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
      const resolverFactory = jest.fn(() => {
        throw new Error('a literal host must not be resolved');
      });
      const provider = new JwksKeyProvider(
        new FakeCache(),
        fetcher,
        resolverFactory,
      );

      await expect(
        provider.resolve({
          organizationId: 'org_acme',
          config: configWithUrl(jwksUrl),
        }),
      ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_URL_UNSAFE' });
      expect(fetcher).not.toHaveBeenCalled();
      expect(resolverFactory).not.toHaveBeenCalled();
    },
  );
});

describe('JwksKeyProvider', () => {
  it('fetches, validates, and caches a remote JWKS without credentials or redirects', async () => {
    const cache = new FakeCache();
    const requests: RequestInit[] = [];
    const provider = new JwksKeyProvider(
      cache,
      async (_url, init) => {
        requests.push(init ?? {});
        return new Response(JSON.stringify(jwks), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      publicLookup(),
      () => 1_000_000,
    );

    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).resolves.toEqual(jwks);
    expect(requests[0]).toMatchObject({
      redirect: 'manual',
      credentials: 'omit',
      headers: { accept: 'application/json' },
    });
    expect(cache.setCount).toBe(1);
  });

  it('coalesces concurrent JWKS resolutions for the same Organization and config', async () => {
    const cache = new FakeCache();
    const { fetch, fetchCount, provider } = gatedProvider(cache);

    await expect(
      resolveDuringFetch(
        fetch,
        () =>
          provider.resolve({
            organizationId: 'org_acme',
            config: remoteConfig,
          }),
        () =>
          provider.resolve({
            organizationId: 'org_acme',
            config: remoteConfig,
          }),
      ),
    ).resolves.toEqual([jwks, jwks]);
    expect(fetchCount()).toBe(1);
  });

  it('keeps an unavailable refresh lock from causing a refetch during its cooldown, and refetches after it', async () => {
    const cache = new FakeCache();
    let lockRequests = 0;
    cache.tryAcquireRefresh = async () => {
      lockRequests += 1;
      return { acquired: false, available: false };
    };
    const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
    let clock = 5_000;
    const provider = new JwksKeyProvider(
      cache,
      fetcher,
      publicLookup(),
      () => clock,
    );
    const forced = () =>
      provider.resolve({
        organizationId: 'org_acme',
        config: remoteConfig,
        forceRefresh: true,
      });

    // The first forced refresh finds the lock unavailable, records a cooldown,
    // and fetches anyway.
    await expect(forced()).resolves.toEqual(jwks);
    expect({ lockRequests, fetches: fetcher.mock.calls.length }).toEqual({
      lockRequests: 1,
      fetches: 1,
    });

    // Inside the cooldown the provider keeps asking for the lock but serves what
    // it has instead of refetching, so an unavailable lock cannot turn every
    // request into an outbound JWKS fetch.
    clock += JWKS_REFRESH_COOLDOWN_MS - 1;
    await expect(forced()).resolves.toEqual(jwks);
    expect({ lockRequests, fetches: fetcher.mock.calls.length }).toEqual({
      lockRequests: 2,
      fetches: 1,
    });

    // Past the cooldown it refetches.
    clock += 2;
    await expect(forced()).resolves.toEqual(jwks);
    expect({ lockRequests, fetches: fetcher.mock.calls.length }).toEqual({
      lockRequests: 3,
      fetches: 2,
    });
  });

  it('coalesces concurrent forced refreshes before acquiring the Redis refresh lock', async () => {
    const cache = new FakeCache();
    let lockRequests = 0;
    cache.tryAcquireRefresh = async () => {
      lockRequests += 1;
      return lockRequests === 1
        ? { acquired: true, available: true }
        : { acquired: false, available: true };
    };
    const { fetch, fetchCount, provider } = gatedProvider(cache);

    await expect(
      resolveDuringFetch(
        fetch,
        () =>
          provider.resolve({
            organizationId: 'org_acme',
            config: remoteConfig,
            forceRefresh: true,
          }),
        () =>
          provider.resolve({
            organizationId: 'org_acme',
            config: remoteConfig,
            forceRefresh: true,
          }),
      ),
    ).resolves.toEqual([jwks, jwks]);
    expect(lockRequests).toBe(1);
    expect(fetchCount()).toBe(1);
  });

  it('serves stale keys when another process owns the forced refresh lock', async () => {
    const cache = new FakeCache();
    const staleJwks = { keys: [] };
    cache.entry = { jwks: staleJwks, freshUntil: 1_000, staleUntil: 3_000 };
    let markLockRequested: (() => void) | undefined;
    let releaseLock: ((lock: JwksRefreshLock) => void) | undefined;
    const lockRequested = new Promise<void>((resolve) => {
      markLockRequested = resolve;
    });
    const lock = new Promise<JwksRefreshLock>((resolve) => {
      releaseLock = resolve;
    });
    cache.tryAcquireRefresh = () => {
      markLockRequested?.();
      return lock;
    };

    const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
    const provider = new JwksKeyProvider(
      cache,
      fetcher,
      publicLookup(),
      () => 2_000,
    );

    const forced = provider.resolve({
      organizationId: 'org_acme',
      config: remoteConfig,
      forceRefresh: true,
    });
    await lockRequested;
    const regular = provider.resolve({
      organizationId: 'org_acme',
      config: remoteConfig,
    });
    await expect(regular).resolves.toEqual(staleJwks);

    releaseLock?.({ acquired: false, available: true });

    await expect(forced).resolves.toEqual(staleJwks);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reserves process capacity while a forced refresh waits for its lock', async () => {
    const cache = new FakeCache();
    let markLockRequested: (() => void) | undefined;
    let releaseLock: ((lock: JwksRefreshLock) => void) | undefined;
    const lockRequested = new Promise<void>((resolve) => {
      markLockRequested = resolve;
    });
    const lock = new Promise<JwksRefreshLock>((resolve) => {
      releaseLock = resolve;
    });
    cache.tryAcquireRefresh = () => {
      markLockRequested?.();
      return lock;
    };

    let heldFetches = 0;
    let markHeldFetchesStarted: (() => void) | undefined;
    let markForcedFetchStarted: (() => void) | undefined;
    const heldFetchesStarted = new Promise<void>((resolve) => {
      markHeldFetchesStarted = resolve;
    });
    const forcedFetchStarted = new Promise<void>((resolve) => {
      markForcedFetchStarted = resolve;
    });
    const provider = new JwksKeyProvider(
      cache,
      async (url) => {
        if (url.includes('/held/')) {
          heldFetches += 1;
          if (heldFetches === 7) markHeldFetchesStarted?.();
          return new Promise<Response>(() => undefined);
        }
        if (url.includes('/forced/')) markForcedFetchStarted?.();
        return new Response(JSON.stringify(jwks));
      },
      publicLookup(),
    );

    const held = Array.from({ length: 7 }, (_, index) =>
      provider.validateRemote({
        organizationId: `org_held_${index}`,
        url: `https://id.acme.edu/held/${index}`,
      }),
    );
    await heldFetchesStarted;

    const forced = provider.resolve({
      organizationId: 'org_forced',
      config: configWithUrl('https://id.acme.edu/forced/jwks.json'),
      forceRefresh: true,
    });
    await lockRequested;

    await expect(
      provider.validateRemote({
        organizationId: 'org_eighth',
        url: 'https://id.acme.edu/eighth/jwks.json',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
      retryable: true,
    });

    releaseLock?.({ acquired: true, available: true });
    await forcedFetchStarted;
    await expect(forced).resolves.toEqual(jwks);
    expect(heldFetches).toBe(7);
    void held;
  });

  it('caps concurrent Organizations, serves usable stale keys, and rejects cold validation', async () => {
    const cache = new FakeCache();
    cache.entry = { jwks, freshUntil: 1_000, staleUntil: 3_000 };
    let fetches = 0;
    let markFull: (() => void) | undefined;
    const full = new Promise<void>((resolve) => {
      markFull = resolve;
    });
    const provider = new JwksKeyProvider(
      cache,
      async () => {
        fetches += 1;
        if (fetches === 8) markFull?.();
        return new Promise<Response>(() => undefined);
      },
      publicLookup(),
      () => 2_000,
    );

    const active = Array.from({ length: 8 }, (_, index) =>
      provider.validateRemote({
        organizationId: `org_${index}`,
        url: remoteConfig.jwksUrl ?? '',
      }),
    );
    await full;

    await expect(
      provider.resolve({
        organizationId: 'org_stale',
        config: remoteConfig,
      }),
    ).resolves.toEqual(jwks);
    await expect(
      provider.validateRemote({
        organizationId: 'org_cold',
        url: remoteConfig.jwksUrl ?? '',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
    expect(fetches).toBe(8);
    void active;
  });
});
