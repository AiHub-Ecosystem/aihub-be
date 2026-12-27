import {
  FakeCache,
  configWithUrl,
  jwks,
  publicLookup,
  remoteConfig,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  JWKS_FRESH_TTL_MS,
  JWKS_MAX_CONCURRENT_ORGANIZATIONS,
  JWKS_MAX_RESPONSE_BYTES,
  JWKS_STALE_TTL_MS,
  JwksKeyProvider,
} from './jwks-key-provider';
describe('JwksKeyProvider', () => {
  it('negatively caches a cold JWKS failure for 30 seconds with a retry hint', async () => {
    const cache = new FakeCache();
    let clock = 10_000;
    const fetcher = jest
      .fn()
      .mockRejectedValueOnce(new Error('provider down'))
      .mockResolvedValueOnce(new Response(JSON.stringify(jwks)));
    const provider = new JwksKeyProvider(
      cache,
      fetcher,
      publicLookup(),
      () => clock,
    );

    await expect(
      provider.resolve({ organizationId: 'org_cold', config: remoteConfig }),
    ).rejects.toMatchObject({ httpStatus: 503 });
    await expect(
      provider.resolve({ organizationId: 'org_cold', config: remoteConfig }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      retryable: true,
      // The hint is spread over [base, base + 1 s) (#1352).
      retryAfterMs: expect.closeTo(30_499.5, -3) as unknown,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += 30_001;
    await expect(
      provider.resolve({ organizationId: 'org_cold', config: remoteConfig }),
    ).resolves.toEqual(jwks);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not let one configuration version negative-cache another', async () => {
    const fetcher = jest
      .fn()
      .mockRejectedValueOnce(new Error('provider down'))
      .mockResolvedValueOnce(new Response(JSON.stringify(jwks)));
    const provider = new JwksKeyProvider(
      new FakeCache(),
      fetcher,
      publicLookup(),
      () => 10_000,
    );

    await expect(
      provider.resolve({
        organizationId: 'org_cold',
        config: { ...remoteConfig, jwksCacheVersion: '1' },
      }),
    ).rejects.toMatchObject({ httpStatus: 503 });
    await expect(
      provider.resolve({
        organizationId: 'org_cold',
        config: { ...remoteConfig, jwksCacheVersion: '2' },
      }),
    ).resolves.toEqual(jwks);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('shortens JWKS fresh and stale TTLs with downward-only jitter', async () => {
    const cache = new FakeCache();
    const now = 10_000;
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    const provider = new JwksKeyProvider(
      cache,
      async () => new Response(JSON.stringify(jwks)),
      publicLookup(),
      () => now,
    );

    await provider.resolve({
      organizationId: 'org_acme',
      config: remoteConfig,
    });
    random.mockRestore();

    expect(cache.entry?.freshUntil).toBe(now + JWKS_FRESH_TTL_MS / 2);
    expect(cache.entry?.staleUntil).toBe(now + JWKS_STALE_TTL_MS / 2);
  });

  it('returns the contracted unavailable error when there is no usable cache', async () => {
    const provider = new JwksKeyProvider(
      new FakeCache(),
      async () => Promise.reject(new Error('provider down')),
      publicLookup(),
      () => 2_000,
    );

    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
      httpStatus: 503,
    });
  });

  it('rejects a non-443 port before DNS resolution or fetch', async () => {
    const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
    const resolverFactory = jest.fn(publicLookup());
    const provider = new JwksKeyProvider(
      new FakeCache(),
      fetcher,
      resolverFactory,
    );

    await expect(
      provider.validateRemote({
        organizationId: 'org_acme',
        url: 'https://id.acme.edu:8443/.well-known/jwks.json',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_URL_UNSAFE',
      httpStatus: 400,
      retryable: false,
    });
    expect(resolverFactory).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['http://id.acme.edu/keys', '8.8.8.8'],
    ['https://user:password@id.acme.edu/keys', '8.8.8.8'],
    ['https://id.acme.edu:8443/keys', '8.8.8.8'],
    ['https://id.acme.edu/keys', '169.254.169.254'],
  ])('rejects unsafe JWKS URL %s', async (url, address) => {
    const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
    const provider = new JwksKeyProvider(
      new FakeCache(),
      fetcher,
      publicLookup(address),
      () => 1_000,
    );

    await expect(
      provider.resolve({
        organizationId: 'org_acme',
        config: configWithUrl(url),
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_URL_UNSAFE' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  // One address per family proves the provider applies the check; the full
  // table of ranges is in jwks-host-safety.spec.ts.
  it.each(['192.0.2.10', 'fc00::1'])(
    'rejects reserved address range %s during uncached validation',
    async (address) => {
      const fetcher = jest.fn(async () => new Response(JSON.stringify(jwks)));
      const provider = new JwksKeyProvider(
        new FakeCache(),
        fetcher,
        publicLookup(address),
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
    },
  );

  it('classifies rejected redirects as unsafe without following them', async () => {
    let redirectMode: string | undefined;
    const provider = new JwksKeyProvider(
      new FakeCache(),
      async (_url, init) => {
        redirectMode = init?.redirect;
        return new Response('', {
          status: 302,
          headers: { location: 'http://127.0.0.1/internal' },
        });
      },
      publicLookup(),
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
    expect(redirectMode).toBe('manual');
  });

  it('classifies DNS and network failures as retryable source unavailability', async () => {
    const dnsFailure = new JwksKeyProvider(
      new FakeCache(),
      async () => new Response(JSON.stringify(jwks)),
      () => ({
        resolve4: async () => Promise.reject(new Error('private DNS details')),
        resolve6: async () => [],
        cancel: jest.fn(),
      }),
    );
    await expect(
      dnsFailure.validateRemote({
        organizationId: 'org_acme',
        url: remoteConfig.jwksUrl ?? '',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });

    const networkFailure = new JwksKeyProvider(
      new FakeCache(),
      async () => Promise.reject(new Error('private network details')),
      publicLookup(),
    );
    await expect(
      networkFailure.validateRemote({
        organizationId: 'org_acme',
        url: remoteConfig.jwksUrl ?? '',
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
      retryable: true,
      message: 'JWKS source is unavailable',
    });
  });

  it.each([
    [401, false],
    [404, false],
    [408, true],
    [425, true],
    [429, true],
    [500, true],
  ])(
    'classifies unsuccessful JWKS response %s as retryable=%s',
    async (status, retryable) => {
      const provider = new JwksKeyProvider(
        new FakeCache(),
        async () => new Response('', { status }),
        publicLookup(),
      );

      await expect(
        provider.validateRemote({
          organizationId: 'org_acme',
          url: remoteConfig.jwksUrl ?? '',
        }),
      ).rejects.toMatchObject({
        code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
        httpStatus: 503,
        retryable,
      });
    },
  );

  it.each(['not-json', '{"keys":[]}', '{"keys":[{"kty":"oct"}]}'])(
    'classifies unsupported JWKS content as invalid without echoing it',
    async (body) => {
      const provider = new JwksKeyProvider(
        new FakeCache(),
        async () => new Response(body),
        publicLookup(),
      );

      await expect(
        provider.validateRemote({
          organizationId: 'org_acme',
          url: remoteConfig.jwksUrl ?? '',
        }),
      ).rejects.toMatchObject({
        code: 'IDENTITY_JWKS_INVALID',
        httpStatus: 400,
        retryable: false,
        message: 'Public JWKS is invalid',
      });
    },
  );

  it('rejects a response over the 64KB cap before caching it', async () => {
    const cache = new FakeCache();
    const provider = new JwksKeyProvider(
      cache,
      async () =>
        new Response(JSON.stringify(jwks), {
          headers: { 'content-length': String(JWKS_MAX_RESPONSE_BYTES + 1) },
        }),
      publicLookup(),
      () => 1_000,
    );

    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });
    expect(cache.setCount).toBe(0);
  });

  it('rejects a body that grows over the 64KB cap without declaring its length', async () => {
    const cache = new FakeCache();
    const document = JSON.stringify(jwks);
    // Valid JSON padded past the cap, so only the byte count can refuse it.
    const oversized = new TextEncoder().encode(
      document + ' '.repeat(JWKS_MAX_RESPONSE_BYTES + 1 - document.length),
    );
    const provider = new JwksKeyProvider(
      cache,
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const half = oversized.length / 2;
              controller.enqueue(oversized.slice(0, half));
              controller.enqueue(oversized.slice(half));
              controller.close();
            },
          }),
        ),
      publicLookup(),
      () => 1_000,
    );

    await expect(
      provider.resolve({ organizationId: 'org_acme', config: remoteConfig }),
    ).rejects.toMatchObject({ code: 'IDENTITY_JWKS_INVALID' });
    expect(cache.setCount).toBe(0);
  });

  it('keeps inline-only configuration independent of the network and cache', async () => {
    const cache = new FakeCache();
    const fetcher = jest.fn(async () => new Response('not used'));
    const provider = new JwksKeyProvider(cache, fetcher, publicLookup());

    await expect(
      provider.resolve({
        organizationId: 'org_acme',
        config: {
          ...remoteConfig,
          jwksUrl: null,
          publicKeysJwks: jwks,
        },
      }),
    ).resolves.toEqual(jwks);
    expect(fetcher).not.toHaveBeenCalled();
    expect(cache.setCount).toBe(0);
  });

  describe('check order invariance (#1339)', () => {
    it('evaluates cooldown check before capacity check', async () => {
      const cache = new FakeCache();
      const clock = 10_000;
      let fetches = 0;
      let markHeldStarted: (() => void) | undefined;
      const heldStarted = new Promise<void>((resolve) => {
        markHeldStarted = resolve;
      });

      const provider = new JwksKeyProvider(
        cache,
        async (url) => {
          if (url.includes('/held/')) {
            fetches += 1;
            if (fetches === JWKS_MAX_CONCURRENT_ORGANIZATIONS) {
              markHeldStarted?.();
            }
            return new Promise<Response>(() => undefined);
          }
          return Promise.reject(new Error('provider down'));
        },
        publicLookup(),
        () => clock,
      );

      // 1. Establish cold failure cooldown for org_cooldown
      await expect(
        provider.resolve({
          organizationId: 'org_cooldown',
          config: configWithUrl('https://id.acme.edu/cooldown/jwks.json'),
        }),
      ).rejects.toMatchObject({
        httpStatus: 503,
      });

      // 2. Fill concurrent capacity to JWKS_MAX_CONCURRENT_ORGANIZATIONS
      const held = Array.from(
        { length: JWKS_MAX_CONCURRENT_ORGANIZATIONS },
        (_, index) =>
          provider.validateRemote({
            organizationId: `org_held_${index}`,
            url: `https://id.acme.edu/held/${index}`,
          }),
      );
      await heldStarted;

      // 3. Resolve org_cooldown while at full capacity.
      // Because cooldown is evaluated before capacity, it must fail with IDENTITY_PROVIDER_UNAVAILABLE (cooldown),
      // NOT with IDENTITY_JWKS_SOURCE_UNAVAILABLE (capacity).
      await expect(
        provider.resolve({
          organizationId: 'org_cooldown',
          config: configWithUrl('https://id.acme.edu/cooldown/jwks.json'),
        }),
      ).rejects.toMatchObject({
        code: 'IDENTITY_PROVIDER_UNAVAILABLE',
        httpStatus: 503,
      });

      void held;
    });

    it('evaluates capacity check before acquiring forced-refresh lock', async () => {
      const cache = new FakeCache();
      const lockSpy = jest.spyOn(cache, 'tryAcquireRefresh');
      let fetches = 0;
      let markHeldStarted: (() => void) | undefined;
      const heldStarted = new Promise<void>((resolve) => {
        markHeldStarted = resolve;
      });

      const provider = new JwksKeyProvider(
        cache,
        async () => {
          fetches += 1;
          if (fetches === JWKS_MAX_CONCURRENT_ORGANIZATIONS) {
            markHeldStarted?.();
          }
          return new Promise<Response>(() => undefined);
        },
        publicLookup(),
      );

      // Fill concurrent capacity to JWKS_MAX_CONCURRENT_ORGANIZATIONS
      const held = Array.from(
        { length: JWKS_MAX_CONCURRENT_ORGANIZATIONS },
        (_, index) =>
          provider.validateRemote({
            organizationId: `org_held_${index}`,
            url: `https://id.acme.edu/held/${index}`,
          }),
      );
      await heldStarted;

      // Forced refresh when at capacity must reject with capacity error BEFORE acquiring the refresh lock
      await expect(
        provider.resolve({
          organizationId: 'org_forced_overflow',
          config: configWithUrl('https://id.acme.edu/forced/jwks.json'),
          forceRefresh: true,
        }),
      ).rejects.toMatchObject({
        code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
        retryable: true,
      });
      expect(lockSpy).not.toHaveBeenCalled();
      void held;
    });
  });
});
