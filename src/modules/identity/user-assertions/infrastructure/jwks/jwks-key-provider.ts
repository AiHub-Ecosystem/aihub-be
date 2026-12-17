import { recordIdentityCacheCoalescedWait } from '@/common/observability/metrics/metrics';
import type { PublicJsonWebKeySet } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { identityProviderUnavailable } from '@/modules/identity/shared/application/user-identity-errors';
import { shortenedTtl } from '@/modules/identity/shared/infrastructure/cache/local-cache-policy';
import {
  JWKS_STALE_WINDOW_MS,
  type JwksCacheEntry,
  type JwksCachePort,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';
import type {
  JwksKeyProviderInput,
  JwksKeyProviderPort,
} from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import {
  type FetchedJwks,
  fetchRemoteJwksForOrganization,
} from './jwks-fetch-flight';
import {
  type DnsResolverFactory,
  defaultJwksResolverFactory,
} from './jwks-host-safety';
import {
  releaseJwksRefreshSlot,
  reserveJwksRefreshSlot,
} from './jwks-refresh-slots';
import { type JwksFetcher, defaultJwksFetcher } from './jwks-remote-fetch';
import {
  JWKS_COLD_FAILURE_TTL_MS,
  JwksCapacityError,
  checkJwksCapacity,
  checkJwksCooldown,
  remainingCooldown,
  resolveFreshCache,
  resolveStaticKeySet,
  setCooldown,
  translateJwksFetchError,
} from './jwks-resolution-steps';

export { JWKS_MAX_RESPONSE_BYTES } from './jwks-remote-fetch';
export {
  JWKS_COLD_FAILURE_TTL_MS,
  JWKS_MAX_CONCURRENT_ORGANIZATIONS,
  JWKS_RESOLVER_FULL_DIAGNOSTIC,
  JwksCapacityError,
  checkJwksCapacity,
  checkJwksCooldown,
  resolveFreshCache,
  resolveStaticKeySet,
  translateJwksFetchError,
} from './jwks-resolution-steps';

export const JWKS_FRESH_TTL_MS = 15 * 60 * 1_000;
export const JWKS_STALE_TTL_MS = JWKS_STALE_WINDOW_MS;
export const JWKS_REFRESH_COOLDOWN_MS = 5 * 60 * 1_000;

interface JwksResolutionContext {
  readonly organizationId: string;
  readonly configVersion: string;
  readonly cacheGeneration: string;
  readonly jwksUrl: string;
  readonly flightKey: string;
  readonly cooldownKey: string;
  readonly cached?: JwksCacheEntry | undefined;
  readonly forceRefresh?: boolean | undefined;
  readonly rejectOnRefreshFailure?: boolean | undefined;
  readonly now: number;
}

export class JwksKeyProvider implements JwksKeyProviderPort {
  private readonly localRefreshCooldown = new Map<string, number>();
  private readonly refreshFailureCooldown = new Map<string, number>();
  private readonly coldFailureCooldown = new Map<string, number>();
  private readonly refreshReservations = new Map<string, string>();
  private readonly flights = new Map<
    string,
    {
      readonly key: string;
      readonly promise: Promise<FetchedJwks>;
    }
  >();
  // Waiters share publication, not just the network response: none can bypass its fence.
  private readonly resolutions = new Map<
    string,
    {
      readonly key: string;
      readonly promise: Promise<PublicJsonWebKeySet>;
    }
  >();

  constructor(
    private readonly cache: JwksCachePort,
    private readonly fetcher: JwksFetcher = defaultJwksFetcher,
    private readonly resolverFactory: DnsResolverFactory = defaultJwksResolverFactory,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async validateRemote(input: {
    readonly organizationId: string;
    readonly url: string;
  }): Promise<PublicJsonWebKeySet> {
    const snapshot = await this.cache.getJwks(input.organizationId, '1');
    const key = JSON.stringify(['1', snapshot.generation, input.url]);
    const serving = this.resolutions.get(input.organizationId);
    if (serving?.key === key) return serving.promise;
    return (
      await fetchRemoteJwksForOrganization(
        this.flights,
        this.refreshReservations,
        this.fetcher,
        this.resolverFactory,
        input.organizationId,
        input.url,
        key,
        this.now,
      )
    ).jwks;
  }

  async resolve(input: JwksKeyProviderInput): Promise<PublicJsonWebKeySet> {
    const staticKeys = resolveStaticKeySet(input.config);
    if (staticKeys !== undefined) return staticKeys;
    const configVersion = input.config.jwksCacheVersion ?? '1';
    const snapshot = await this.cache.getJwks(
      input.organizationId,
      configVersion,
    );
    const ctx: JwksResolutionContext = {
      organizationId: input.organizationId,
      configVersion,
      cacheGeneration: snapshot.generation,
      jwksUrl: input.config.jwksUrl ?? '',
      flightKey: JSON.stringify([
        configVersion,
        snapshot.generation,
        input.config.jwksUrl ?? '',
      ]),
      cooldownKey: JSON.stringify([input.organizationId, configVersion]),
      cached: snapshot.entry,
      forceRefresh: input.forceRefresh,
      rejectOnRefreshFailure: input.rejectOnRefreshFailure,
      now: this.now(),
    };
    const fresh = resolveFreshCache(
      ctx.cached,
      ctx.forceRefresh,
      ctx.now,
      snapshot.freshUntilElapsed,
    );
    if (fresh !== undefined) return fresh;
    if (
      ctx.forceRefresh !== true &&
      ctx.cached !== undefined &&
      ctx.cached.staleUntil > ctx.now
    ) {
      if (
        remainingCooldown(
          this.refreshFailureCooldown,
          ctx.cooldownKey,
          ctx.now,
        ) === 0
      ) {
        void this.fetchAndCache(ctx).catch(() => undefined);
      }
      return ctx.cached.jwks;
    }
    // Cooldown precedes capacity; capacity precedes shared refresh admission (#1339).
    const cooldown = checkJwksCooldown({
      refreshFailureCooldown: this.refreshFailureCooldown,
      coldFailureCooldown: this.coldFailureCooldown,
      cooldownKey: ctx.cooldownKey,
      now: ctx.now,
      cached: ctx.rejectOnRefreshFailure === true ? undefined : ctx.cached,
    });
    if (cooldown !== undefined) return cooldown;
    const capacity = checkJwksCapacity({
      organizationId: ctx.organizationId,
      activeFlights: this.flights,
      reservations: this.refreshReservations,
      cached: ctx.rejectOnRefreshFailure === true ? undefined : ctx.cached,
      now: ctx.now,
    });
    if (capacity !== undefined) return capacity;
    try {
      return await this.fetchAndCache(ctx);
    } catch (error) {
      const current = await this.cache.getJwks(
        ctx.organizationId,
        ctx.configVersion,
      );
      return translateJwksFetchError(
        error,
        ctx.rejectOnRefreshFailure === true ? undefined : current.entry,
        this.now(),
      );
    }
  }

  private async fetchAndCache(
    ctx: JwksResolutionContext,
  ): Promise<PublicJsonWebKeySet> {
    const existing = this.resolutions.get(ctx.organizationId);
    if (existing !== undefined) {
      if (existing.key !== ctx.flightKey)
        return Promise.reject(new JwksCapacityError());
      recordIdentityCacheCoalescedWait('jwks');
      return existing.promise;
    }
    if (
      !reserveJwksRefreshSlot(
        this.flights,
        this.refreshReservations,
        ctx.organizationId,
        ctx.flightKey,
      )
    ) {
      return Promise.reject(new JwksCapacityError());
    }
    const promise = this.loadAndPublish(ctx).finally(() => {
      this.resolutions.delete(ctx.organizationId);
      releaseJwksRefreshSlot(
        this.refreshReservations,
        ctx.organizationId,
        ctx.flightKey,
      );
    });
    this.resolutions.set(ctx.organizationId, { key: ctx.flightKey, promise });
    return promise;
  }

  private async loadAndPublish(
    ctx: JwksResolutionContext,
  ): Promise<PublicJsonWebKeySet> {
    try {
      const lock = await this.cache.tryAcquireRefresh(ctx.organizationId);
      if (lock.available && !lock.acquired && ctx.forceRefresh === true) {
        if (ctx.rejectOnRefreshFailure === true)
          throw identityProviderUnavailable();
        // Another process owns the refresh: serve the current cached set, or
        // an empty set the verifier rejects as an invalid assertion (a forged
        // entry reads back as no entry).
        const snapshot = await this.cache.getJwks(
          ctx.organizationId,
          ctx.configVersion,
        );
        return snapshot.entry?.jwks ?? { keys: [] };
      }
      if (!lock.available && ctx.forceRefresh === true) {
        if (
          remainingCooldown(
            this.localRefreshCooldown,
            ctx.organizationId,
            this.now(),
          ) > 0
        ) {
          if (ctx.rejectOnRefreshFailure === true)
            throw identityProviderUnavailable();
          return await this.currentKeys(ctx);
        }
        setCooldown(
          this.localRefreshCooldown,
          ctx.organizationId,
          this.now() + JWKS_REFRESH_COOLDOWN_MS,
        );
      }
      const fetched = await fetchRemoteJwksForOrganization(
        this.flights,
        this.refreshReservations,
        this.fetcher,
        this.resolverFactory,
        ctx.organizationId,
        ctx.jwksUrl,
        ctx.flightKey,
        this.now,
      );
      const { jwks } = fetched;
      const freshMs = shortenedTtl(JWKS_FRESH_TTL_MS);
      const staleMs = shortenedTtl(JWKS_STALE_TTL_MS);
      // A non-owner cold fetch still attempts the source (outage semantics).
      // When the holder's token is known it may publish under the live lease
      // (the Lua check re-validates atomically); without a token it must not
      // write at all, and the current cache state decides the outcome.
      const published =
        lock.available && !lock.acquired && lock.ownerToken === undefined
          ? false
          : await this.cache.setJwks(
              ctx.organizationId,
              ctx.configVersion,
              ctx.cacheGeneration,
              {
                jwks,
                freshUntil: fetched.fetchedAt + freshMs,
                staleUntil: fetched.fetchedAt + staleMs,
              },
              lock.ownerToken === undefined
                ? undefined
                : {
                    ownerToken: lock.ownerToken,
                    freshUntilElapsed: fetched.fetchedAtElapsed + freshMs,
                    staleUntilElapsed: fetched.fetchedAtElapsed + staleMs,
                  },
            );
      if (!published || performance.now() >= fetched.fetchedAtElapsed + staleMs)
        return await this.currentKeys(ctx);
      this.refreshFailureCooldown.delete(ctx.cooldownKey);
      this.coldFailureCooldown.delete(ctx.cooldownKey);
      return jwks;
    } catch (error) {
      if (!(error instanceof JwksCapacityError)) {
        setCooldown(
          ctx.cached === undefined
            ? this.coldFailureCooldown
            : this.refreshFailureCooldown,
          ctx.cooldownKey,
          this.now() +
            (ctx.cached === undefined
              ? JWKS_COLD_FAILURE_TTL_MS
              : JWKS_REFRESH_COOLDOWN_MS),
        );
      }
      // Share the refresh outcome, not a caller's stale-fallback preference.
      return translateJwksFetchError(error, undefined, this.now());
    }
  }

  private async currentKeys(
    ctx: JwksResolutionContext,
  ): Promise<PublicJsonWebKeySet> {
    const snapshot = await this.cache.getJwks(
      ctx.organizationId,
      ctx.configVersion,
    );
    if (snapshot.entry !== undefined && snapshot.entry.staleUntil > this.now())
      return snapshot.entry.jwks;
    throw identityProviderUnavailable();
  }
}
