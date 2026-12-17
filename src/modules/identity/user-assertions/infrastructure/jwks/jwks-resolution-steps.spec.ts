import { AppError } from '@/common/errors/app-error';
import {
  expectThrows,
  jwks,
  remoteConfig,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import type { JwksCacheEntry } from '@/modules/identity/user-assertions/application/jwks-cache.port';
import { sample } from '../../../../../../test/support/metrics/metric-sample';
import {
  JWKS_COLD_FAILURE_TTL_MS,
  JWKS_MAX_CONCURRENT_ORGANIZATIONS,
  JWKS_RESOLVER_FULL_DIAGNOSTIC,
  JwksCapacityError,
  checkJwksCapacity,
  checkJwksCooldown,
  resolveFreshCache,
  resolveStaticKeySet,
  translateJwksFetchError,
} from './jwks-key-provider';
describe('JwksKeyProvider named resolution step units (#1339)', () => {
  describe('resolveStaticKeySet', () => {
    it('returns undefined when jwksUrl is configured', () => {
      expect(resolveStaticKeySet(remoteConfig)).toBeUndefined();
    });

    it('returns static keys when jwksUrl is null and publicKeysJwks is present', () => {
      expect(
        resolveStaticKeySet({
          ...remoteConfig,
          jwksUrl: null,
          publicKeysJwks: jwks,
        }),
      ).toEqual(jwks);
    });

    it('throws IDENTITY_PROVIDER_UNAVAILABLE when both jwksUrl and publicKeysJwks are null', () => {
      expect(
        expectThrows(() =>
          resolveStaticKeySet({
            ...remoteConfig,
            jwksUrl: null,
            publicKeysJwks: null,
          }),
        ),
      ).toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
    });
  });

  describe('resolveFreshCache', () => {
    const cachedEntry: JwksCacheEntry = {
      jwks,
      freshUntil: 10_000,
      staleUntil: 20_000,
    };

    it('returns cached jwks when fresh and forceRefresh is false', () => {
      expect(resolveFreshCache(cachedEntry, false, 5_000)).toEqual(jwks);
      expect(resolveFreshCache(cachedEntry, undefined, 5_000)).toEqual(jwks);
    });

    it('returns undefined when forceRefresh is true', () => {
      expect(resolveFreshCache(cachedEntry, true, 5_000)).toBeUndefined();
    });

    it('returns undefined when freshUntil has passed', () => {
      expect(resolveFreshCache(cachedEntry, false, 10_001)).toBeUndefined();
    });

    it('returns undefined when cached is undefined', () => {
      expect(resolveFreshCache(undefined, false, 5_000)).toBeUndefined();
    });
  });

  describe('checkJwksCooldown', () => {
    const now = 5_000;
    const cooldownKey = '["org_test","1"]';
    const staleEntry: JwksCacheEntry = {
      jwks,
      freshUntil: 1_000,
      staleUntil: 10_000,
    };

    it('returns undefined when no cooldowns are active', () => {
      const refreshFailureCooldown = new Map<string, number>();
      const coldFailureCooldown = new Map<string, number>();
      expect(
        checkJwksCooldown({
          refreshFailureCooldown,
          coldFailureCooldown,
          cooldownKey,
          now,
        }),
      ).toBeUndefined();
    });

    it('returns undefined when cooldown timestamp is in the past', () => {
      const refreshFailureCooldown = new Map([[cooldownKey, now - 10]]);
      const coldFailureCooldown = new Map<string, number>();
      expect(
        checkJwksCooldown({
          refreshFailureCooldown,
          coldFailureCooldown,
          cooldownKey,
          now,
        }),
      ).toBeUndefined();
    });

    it('serves usable stale keys when cooldown is active', () => {
      const refreshFailureCooldown = new Map([[cooldownKey, now + 1_000]]);
      const coldFailureCooldown = new Map<string, number>();
      expect(
        checkJwksCooldown({
          refreshFailureCooldown,
          coldFailureCooldown,
          cooldownKey,
          now,
          cached: staleEntry,
        }),
      ).toEqual(jwks);
    });

    it('throws IDENTITY_PROVIDER_UNAVAILABLE with jittered hint when cooldown is active without stale keys', () => {
      const coldFailureCooldown = new Map([[cooldownKey, now + 1_000]]);
      const refreshFailureCooldown = new Map<string, number>();
      expect(
        expectThrows(() =>
          checkJwksCooldown({
            refreshFailureCooldown,
            coldFailureCooldown,
            cooldownKey,
            now,
            random: () => 0.5,
          }),
        ),
      ).toMatchObject({
        code: 'IDENTITY_PROVIDER_UNAVAILABLE',
        retryable: true,
      });
    });
  });

  describe('checkJwksCapacity', () => {
    const now = 5_000;
    const staleEntry: JwksCacheEntry = {
      jwks,
      freshUntil: 1_000,
      staleUntil: 10_000,
    };

    it('returns undefined when capacity is below limit', () => {
      const activeFlights = new Map([['org_1', {}]]);
      const reservations = new Map<string, string>();
      expect(
        checkJwksCapacity({
          organizationId: 'org_target',
          activeFlights,
          reservations,
          now,
        }),
      ).toBeUndefined();
    });

    it('returns undefined when capacity is at limit but organization already has active flight or reservation', () => {
      const activeFlights = new Map(
        Array.from({ length: JWKS_MAX_CONCURRENT_ORGANIZATIONS }, (_, i) => [
          i === 0 ? 'org_target' : `org_${i}`,
          {},
        ]),
      );
      const reservations = new Map<string, string>();
      expect(
        checkJwksCapacity({
          organizationId: 'org_target',
          activeFlights,
          reservations,
          now,
        }),
      ).toBeUndefined();
    });

    it('serves usable stale keys when capacity is exhausted', () => {
      const activeFlights = new Map(
        Array.from({ length: JWKS_MAX_CONCURRENT_ORGANIZATIONS }, (_, i) => [
          `org_${i}`,
          {},
        ]),
      );
      const reservations = new Map<string, string>();
      expect(
        checkJwksCapacity({
          organizationId: 'org_target',
          activeFlights,
          reservations,
          cached: staleEntry,
          now,
        }),
      ).toEqual(jwks);
    });

    it('throws JwksCapacityError when capacity is exhausted without usable stale keys', async () => {
      const before = Number(
        (await sample('aihub_jwks_resolver_full_total')) ?? 0,
      );
      const activeFlights = new Map(
        Array.from({ length: JWKS_MAX_CONCURRENT_ORGANIZATIONS }, (_, i) => [
          `org_${i}`,
          {},
        ]),
      );
      const reservations = new Map<string, string>();
      expect(() =>
        checkJwksCapacity({
          organizationId: 'org_target',
          activeFlights,
          reservations,
          now,
        }),
      ).toThrow(JwksCapacityError);
      expect(Number(await sample('aihub_jwks_resolver_full_total'))).toBe(
        before + 1,
      );
    });

    it('keeps the customer source failure distinct from a resolver-full refusal', () => {
      const capacity = expectThrows(() =>
        translateJwksFetchError(new JwksCapacityError(), undefined, now),
      ) as AppError;
      const source = expectThrows(() =>
        translateJwksFetchError(new Error('provider down'), undefined, now),
      ) as AppError;

      expect(capacity.diagnostic).toBe(JWKS_RESOLVER_FULL_DIAGNOSTIC);
      expect(source.code).toBe('IDENTITY_PROVIDER_UNAVAILABLE');
      expect(source.diagnostic).toBeUndefined();
    });
  });

  describe('translateJwksFetchError', () => {
    const now = 5_000;
    const staleEntry: JwksCacheEntry = {
      jwks,
      freshUntil: 1_000,
      staleUntil: 10_000,
    };

    it('serves usable stale keys regardless of error', () => {
      expect(
        translateJwksFetchError(new Error('upstream crash'), staleEntry, now),
      ).toEqual(jwks);
      expect(
        translateJwksFetchError(
          new AppError({
            code: 'IDENTITY_JWKS_URL_UNSAFE',
            message: 'unsafe',
            retryable: false,
          }),
          staleEntry,
          now,
        ),
      ).toEqual(jwks);
    });

    it.each([
      'IDENTITY_JWKS_URL_UNSAFE',
      'IDENTITY_JWKS_INVALID',
      'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
    ] as const)(
      'rethrows typed refusal %s unchanged when no usable stale keys',
      (code) => {
        const error = new AppError({
          code,
          message: 'typed error',
          retryable: false,
        });
        expect(() => translateJwksFetchError(error, undefined, now)).toThrow(
          error,
        );
      },
    );

    it('rethrows JwksCapacityError as IDENTITY_JWKS_SOURCE_UNAVAILABLE with its bounded diagnostic', () => {
      expect(
        expectThrows(() =>
          translateJwksFetchError(new JwksCapacityError(), undefined, now),
        ),
      ).toMatchObject({
        code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
        diagnostic: JWKS_RESOLVER_FULL_DIAGNOSTIC,
      });
    });

    it('maps unexpected error to IDENTITY_PROVIDER_UNAVAILABLE with retry hint', () => {
      expect(
        expectThrows(() =>
          translateJwksFetchError(
            new Error('upstream connection reset'),
            undefined,
            now,
            () => 0,
          ),
        ),
      ).toMatchObject({
        code: 'IDENTITY_PROVIDER_UNAVAILABLE',
        retryable: true,
        retryAfterMs: JWKS_COLD_FAILURE_TTL_MS,
      });
    });
  });
});
