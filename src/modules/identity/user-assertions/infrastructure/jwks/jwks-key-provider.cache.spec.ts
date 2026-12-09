import { AppError } from '@/common/errors/app-error';
import {
  FakeCache,
  gatedJwksFetch,
  jwks,
  publicLookup,
  remoteConfig,
  resolveDuringFetch,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import { JWKS_REFRESH_COOLDOWN_MS, JwksKeyProvider } from './jwks-key-provider';
describe('JwksKeyProvider', () => {
  it('uses a fresh cache entry without fetching again', async () => {
    const cache = new FakeCache();
    cache.entry = {
      jwks,
      freshUntil: 2_000,
      staleUntil: 3_000,
    };
    let fetches = 0;
    const provider = new JwksKeyProvider(
      cache,
      async () => {
        fetches += 1;
        return new Response(JSON.stringify(jwks));
      },
      publicLookup(),
      () => 1_000,
    );

    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).resolves.toEqual(jwks);
    expect(fetches).toBe(0);
  });

  it('validates a URL with one protected fetch while bypassing fresh cache data', async () => {
    const cache = new FakeCache();
    cache.entry = {
      jwks: { keys: [] },
      freshUntil: 10_000,
      staleUntil: 20_000,
    };
    let fetches = 0;
    let lookups = 0;
    const provider = new JwksKeyProvider(
      cache,
      async () => {
        fetches += 1;
        return new Response(JSON.stringify(jwks));
      },
      () => ({
        resolve4: async () => {
          lookups += 1;
          return ['8.8.8.8'];
        },
        resolve6: async () => [],
        cancel: jest.fn(),
      }),
      () => 1_000,
    );

    await provider.validateRemote({
      organizationId: 'org_acme',
      url: remoteConfig.jwksUrl ?? '',
    });

    expect(fetches).toBe(1);
    expect(lookups).toBe(1);
    expect(cache.setCount).toBe(0);
    expect(cache.entry?.jwks).toEqual({ keys: [] });
  });

  it('coalesces owner validation and assertion lookup for the same Organization and JWKS URL', async () => {
    const cache = new FakeCache();
    let fetches = 0;
    const fetch = gatedJwksFetch();
    const provider = new JwksKeyProvider(
      cache,
      async () => {
        fetches += 1;
        return fetch.fetch();
      },
      publicLookup(),
    );

    await expect(
      resolveDuringFetch(
        fetch,
        () =>
          provider.resolve({
            organizationId: 'org_acme',
            config: remoteConfig,
          }),
        () =>
          provider.validateRemote({
            organizationId: 'org_acme',
            url: remoteConfig.jwksUrl ?? '',
          }),
      ),
    ).resolves.toEqual([jwks, jwks]);
    expect(fetches).toBe(1);
  });

  it('does not accept an unsafe URL from cached keys during save validation', async () => {
    const cache = new FakeCache();
    cache.entry = { jwks, freshUntil: 10_000, staleUntil: 20_000 };
    const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
    const provider = new JwksKeyProvider(
      cache,
      fetcher,
      publicLookup('127.0.0.1'),
      () => 1_000,
    );

    await expect(
      provider.validateRemote({
        organizationId: 'org_acme',
        url: remoteConfig.jwksUrl ?? '',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_URL_UNSAFE',
      retryable: false,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('classifies non-HTTPS URLs as unsafe during save validation', async () => {
    const provider = new JwksKeyProvider(
      new FakeCache(),
      async () => new Response(JSON.stringify(jwks)),
      publicLookup(),
    );

    await expect(
      provider.validateRemote({
        organizationId: 'org_acme',
        url: 'http://id.acme.edu/keys',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_URL_UNSAFE',
      httpStatus: 400,
      retryable: false,
    });
  });

  it('serves stale keys when a refresh fails within the stale window', async () => {
    const cache = new FakeCache();
    cache.entry = { jwks, freshUntil: 1_000, staleUntil: 3_000 };
    const provider = new JwksKeyProvider(
      cache,
      async () => Promise.reject(new Error('provider down')),
      publicLookup(),
      () => 2_000,
    );

    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).resolves.toEqual(jwks);
  });

  it('rejects a strict forced refresh instead of serving stale keys', async () => {
    const cache = new FakeCache();
    cache.entry = { jwks, freshUntil: 1_000, staleUntil: 3_000 };
    const provider = new JwksKeyProvider(
      cache,
      async () => Promise.reject(new Error('provider down')),
      publicLookup(),
      () => 2_000,
    );
    const strict = {
      organizationId: 'org_acme',
      config: remoteConfig,
      forceRefresh: true,
      rejectOnRefreshFailure: true,
    };

    await expect(provider.resolve(strict)).rejects.toBeInstanceOf(AppError);
    await expect(provider.resolve(strict)).rejects.toMatchObject({
      retryable: true,
    });
    // The ordinary path still serves the stale keys.
    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).resolves.toEqual(jwks);
  });

  it('returns stale keys before the background refresh finishes and backs off after failure', async () => {
    const cache = new FakeCache();
    const stale = { keys: [{ ...jwks.keys[0], kid: 'old' }] };
    cache.entry = {
      jwks: stale,
      freshUntil: 1_000,
      staleUntil: JWKS_REFRESH_COOLDOWN_MS + 100_000,
    };
    let clock = 2_000;
    let rejectFetch: ((reason: Error) => void) | undefined;
    let markFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const fetcher = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            rejectFetch = reject;
            markFetchStarted?.();
          }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify(jwks)));
    const provider = new JwksKeyProvider(
      cache,
      fetcher,
      publicLookup(),
      () => clock,
    );

    const resolution = provider.resolve({
      organizationId: 'org_acme',
      config: remoteConfig,
    });
    await fetchStarted;
    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).resolves.toEqual(stale);
    const returnedBeforeFetchFinished = await Promise.race([
      resolution.then(() => true),
      new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
    ]);
    rejectFetch?.(new Error('provider down'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(resolution).resolves.toEqual(stale);

    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).resolves.toEqual(stale);
    await expect(
      provider.resolve({
        organizationId: 'org_acme',
        config: remoteConfig,
        forceRefresh: true,
      }),
    ).resolves.toEqual(stale);
    expect(returnedBeforeFetchFinished).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += JWKS_REFRESH_COOLDOWN_MS + 1;
    await expect(
      provider.resolve({
        organizationId: 'org_acme',
        config: remoteConfig,
        forceRefresh: true,
      }),
    ).resolves.toEqual(jwks);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
