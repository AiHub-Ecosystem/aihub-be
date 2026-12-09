import {
  FakeCache,
  jwks,
  publicLookup,
  remoteConfig,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import { JwksKeyProvider } from './jwks-key-provider';
describe('JwksKeyProvider', () => {
  it('cancels its dedicated DNS resolver at the one-second DNS deadline', async () => {
    jest.useFakeTimers();
    const cancel = jest.fn();
    const resolver = {
      resolve4: () => new Promise<string[]>(() => undefined),
      resolve6: () => new Promise<string[]>(() => undefined),
      cancel,
    };
    const provider = new JwksKeyProvider(
      new FakeCache(),
      async () => new Response(JSON.stringify(jwks)),
      () => resolver,
    );

    try {
      const validation = provider.validateRemote({
        organizationId: 'org_acme',
        url: remoteConfig.jwksUrl ?? '',
      });
      const rejection = validation.then(
        () => {
          throw new Error('Silent DNS unexpectedly resolved');
        },
        (error: unknown) => error,
      );
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(rejection).resolves.toMatchObject({
        code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
        retryable: true,
      });
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('uses successful A records when the AAAA query misses the DNS deadline', async () => {
    const cancel = jest.fn();
    const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
    const provider = new JwksKeyProvider(new FakeCache(), fetcher, () => ({
      resolve4: async () => ['8.8.8.8'],
      resolve6: () => new Promise<string[]>(() => undefined),
      cancel,
    }));

    await expect(
      provider.validateRemote({
        organizationId: 'org_acme',
        url: remoteConfig.jwksUrl ?? '',
      }),
    ).resolves.toEqual(jwks);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('uses the successful address family when the other family returns an error', async () => {
    const provider = new JwksKeyProvider(
      new FakeCache(),
      async () => new Response(JSON.stringify(jwks)),
      () => ({
        resolve4: async () => ['8.8.8.8'],
        resolve6: async () => {
          throw Object.assign(new Error('DNS server failure'), {
            code: 'ESERVFAIL',
          });
        },
        cancel: jest.fn(),
      }),
    );

    await expect(
      provider.validateRemote({
        organizationId: 'org_acme',
        url: remoteConfig.jwksUrl ?? '',
      }),
    ).resolves.toEqual(jwks);
  });

  it('does not let an in-flight old-config fetch repopulate the new cache version', async () => {
    const cache = new FakeCache();
    let finishOldFetch: ((response: Response) => void) | undefined;
    let markOldFetchStarted: (() => void) | undefined;
    const oldFetchStarted = new Promise<void>((resolve) => {
      markOldFetchStarted = resolve;
    });
    let fetchCount = 0;
    const provider = new JwksKeyProvider(
      cache,
      async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          markOldFetchStarted?.();
          return new Promise<Response>((resolve) => {
            finishOldFetch = resolve;
          });
        }
        return new Response(JSON.stringify(jwks));
      },
      publicLookup(),
    );

    const oldResolution = provider.resolve({
      organizationId: 'org_acme',
      config: { ...remoteConfig, jwksCacheVersion: '1' },
    });
    await oldFetchStarted;
    await cache.deleteJwks('org_acme', '1');
    finishOldFetch?.(new Response(JSON.stringify(jwks)));
    await oldResolution;

    await expect(
      provider.resolve({
        organizationId: 'org_acme',
        config: { ...remoteConfig, jwksCacheVersion: '2' },
      }),
    ).resolves.toEqual(jwks);
    expect(fetchCount).toBe(2);
  });

  it('does not let an in-flight fetch survive a retry purge for an unchanged config', async () => {
    const cache = new FakeCache();
    let finishOldFetch: ((response: Response) => void) | undefined;
    let markOldFetchStarted: (() => void) | undefined;
    const oldFetchStarted = new Promise<void>((resolve) => {
      markOldFetchStarted = resolve;
    });
    let fetchCount = 0;
    const provider = new JwksKeyProvider(
      cache,
      async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          markOldFetchStarted?.();
          return new Promise<Response>((resolve) => {
            finishOldFetch = resolve;
          });
        }
        return new Response(JSON.stringify(jwks));
      },
      publicLookup(),
    );
    const unchangedConfig = { ...remoteConfig, jwksCacheVersion: '1' };

    const oldResolution = provider.resolve({
      organizationId: 'org_acme',
      config: unchangedConfig,
    });
    await oldFetchStarted;
    await cache.deleteJwks('org_acme', '1');
    finishOldFetch?.(new Response(JSON.stringify(jwks)));
    await oldResolution;

    await expect(
      provider.resolve({
        organizationId: 'org_acme',
        config: unchangedConfig,
      }),
    ).resolves.toEqual(jwks);
    expect(fetchCount).toBe(2);
  });

  it('does not coalesce a post-purge lookup with the invalidated cache generation', async () => {
    const cache = new FakeCache();
    let finishOldFetch: ((response: Response) => void) | undefined;
    let markOldFetchStarted: (() => void) | undefined;
    const oldFetchStarted = new Promise<void>((resolve) => {
      markOldFetchStarted = resolve;
    });
    let fetchCount = 0;
    const provider = new JwksKeyProvider(
      cache,
      async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          markOldFetchStarted?.();
          return new Promise<Response>((resolve) => {
            finishOldFetch = resolve;
          });
        }
        return new Response(JSON.stringify(jwks));
      },
      publicLookup(),
    );
    const config = { ...remoteConfig, jwksCacheVersion: '1' };

    const oldResolution = provider.resolve({
      organizationId: 'org_acme',
      config,
    });
    await oldFetchStarted;
    await cache.deleteJwks('org_acme', '1');
    const retryResolution = provider.resolve({
      organizationId: 'org_acme',
      config,
    });
    await Promise.resolve();
    await Promise.resolve();

    await expect(retryResolution).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
      httpStatus: 503,
    });
    finishOldFetch?.(new Response(JSON.stringify(jwks)));
    await expect(oldResolution).resolves.toEqual(jwks);
    await expect(
      provider.resolve({ organizationId: 'org_acme', config }),
    ).resolves.toEqual(jwks);
    expect(fetchCount).toBe(2);
  });
});
