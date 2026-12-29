import { isUsableCount } from '@/common/counts/is-usable-count';
import { AppError } from '@/common/errors/app-error';
import { recordIdentityCacheCoalescedWait } from '@/common/observability/metrics/metrics';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import {
  AIHUB_ENVIRONMENT,
  type AihubEnvironment,
} from '@/common/request-context/aihub-environment';
import { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import {
  SANDBOX_TRIAL_SCOPE,
  entitlementOfScope,
  isApiKeyFormat,
} from '@/modules/identity/api-keys/domain/api-key';
import { SANDBOX_API_KEY_RATE_LIMIT_RPM } from '@/modules/identity/shared/application/sandbox-api-key-rate-limit';
import {
  API_KEY_LAST_USED_THROTTLE_MS,
  type ApiKeyAuthenticatorPort,
  type ApiKeyCachePort,
  type ApiKeyCredential,
  type ApiKeyRecord,
  type ApiKeyRepositoryPort,
  type AuthFailureCounterPort,
  type AuthenticatedApiKey,
} from './api-key-authenticator.port';

// The credential format lives in the domain so that the self-service endpoint,
// this authenticator, and the operator CLI share one definition. Only
// `isApiKeyFormat` is re-exported: the spec suite asserts through this module.
export { isApiKeyFormat } from '@/modules/identity/api-keys/domain/api-key';

export const AUTH_FAILURE_LIMIT = 20;
const MAX_API_KEY_LOOKUP_FLIGHTS = 1_024;
// shortcut: 1,024 tracked keys per process; use shared TTL state if new-key
// touches must not be skipped at capacity.
export const API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT = 1_024;
const AUTH_FAILURE_WINDOW_MS = 5 * 60 * 1_000;

export function effectiveScopes(record: ApiKeyRecord): readonly string[] {
  const scopes =
    record.trialUserId === undefined
      ? record.scopes
      : record.scopes.includes(SANDBOX_TRIAL_SCOPE)
        ? ['writing.grade']
        : [];
  return scopes.filter((scope) => {
    const entitlement = entitlementOfScope(scope);
    return (
      entitlement !== undefined && record.entitlements.includes(entitlement)
    );
  });
}

function shouldForceFresh(
  environment: AihubEnvironment,
  override: boolean | undefined,
): boolean {
  return override ?? environment === AIHUB_ENVIRONMENT.sandbox;
}

function unauthorized(): AppError {
  return new AppError({
    code: 'UNAUTHORIZED',
    message: 'Authentication is required',
    retryable: false,
  });
}

function environmentNotAllowed(): AppError {
  return new AppError({
    code: 'ENVIRONMENT_NOT_ALLOWED',
    message: 'API key is not allowed in this environment',
    retryable: false,
  });
}

function organizationSuspended(): AppError {
  return new AppError({
    code: 'FORBIDDEN',
    message: 'Organization is not active',
    retryable: false,
  });
}

function rateLimited(): AppError {
  return new AppError({
    code: 'RATE_LIMITED',
    message: 'Too many authentication failures',
    retryable: true,
    retryAfterMs: AUTH_FAILURE_WINDOW_MS,
  });
}

function apiKeyLookupCapacityExceeded(): AppError {
  return databaseUnavailableError(
    undefined,
    'API-key lookup capacity is temporarily unavailable',
  );
}

function lookupBudgetExhausted(retryAfterMs: number): AppError {
  return new AppError({
    code: 'RATE_LIMITED',
    message: 'Too many API-key lookups',
    retryable: true,
    retryAfterMs,
  });
}

export class ApiKeyAuthenticator implements ApiKeyAuthenticatorPort {
  private readonly lookupFlights = new Map<
    string,
    Promise<ApiKeyRecord | null>
  >();
  private readonly recentLastUsedTouches = new Map<string, number>();

  constructor(
    private readonly repository: ApiKeyRepositoryPort,
    private readonly cache: ApiKeyCachePort,
    private readonly failureCounter: AuthFailureCounterPort,
    private readonly now: () => Date = () => new Date(),
    private readonly logEnvironmentRefusal: (apiKeyId: string) => void = () =>
      undefined,
  ) {}

  async authenticate(
    credentials: ApiKeyCredential,
  ): Promise<AuthenticatedApiKey> {
    if (!isApiKeyFormat(credentials.value)) {
      throw await this.invalidCredential(credentials.clientIp);
    }

    const hashHex = hashApiKey(credentials.value);
    // Sandbox defaults to fresh reads; Practice Content opts into its positive cache.
    const forceFresh = shouldForceFresh(
      credentials.environment,
      credentials.forceFresh,
    );
    let record = forceFresh ? undefined : await this.getCachedRecord(hashHex);

    if (record === undefined) {
      // The brute-force gate sits specifically here, in front of the
      // Postgres lookup, rather than at the top of the method: it exists to
      // protect Postgres from an IP grinding through fresh random guesses
      // (always a cache miss), not to block every request from that IP. A
      // well-formed key that is already cached â€” the common case for a real
      // customer, including a valid request sharing a NAT'd IP with someone
      // else's failed attempts â€” never pays this round trip and is never
      // gated by it, matching the "a legitimate request never touches this
      // counter" contract in the auth design.
      // Forced-fresh reads skip the gate for the same reason (#660): before
      // the lookup nothing distinguishes a valid grading key from a guess,
      // so Postgres confirmation decides below and the deployment-wide
      // lookup budget bounds the guesses. Sandbox additionally spends its
      // per-key budget so unrelated NAT failures do not block valid keys.
      if (
        !forceFresh &&
        credentials.environment !== AIHUB_ENVIRONMENT.sandbox
      ) {
        const currentFailures = await this.getFailureCount(
          credentials.clientIp,
        );
        if (currentFailures >= AUTH_FAILURE_LIMIT) {
          recordRejected('auth');
          throw rateLimited();
        }
      }

      if (
        credentials.environment === AIHUB_ENVIRONMENT.sandbox &&
        !(await this.failureCounter
          .consumeSandboxKeyLookup(hashHex)
          .catch(() => false))
      ) {
        recordRejected('rate_limit');
        throw new AppError({
          code: 'RATE_LIMITED',
          message: 'Too many Sandbox API-key requests',
          retryable: true,
          retryAfterMs: 60_000,
        });
      }

      record = await this.lookupAfterCacheMiss(hashHex, forceFresh);
    }

    return await this.authenticatedRecord(
      record,
      credentials.environment,
      credentials.clientIp,
    );
  }

  async authenticateByHash(input: {
    readonly hash: string;
    readonly environment: AihubEnvironment;
    readonly forceFresh?: true;
  }): Promise<AuthenticatedApiKey> {
    const forceFresh = shouldForceFresh(input.environment, input.forceFresh);
    let record = forceFresh
      ? undefined
      : await this.getCachedRecord(input.hash);
    if (record === undefined)
      record = await this.lookupAfterCacheMiss(input.hash, forceFresh);
    return await this.authenticatedRecord(record, input.environment);
  }

  private async lookupAfterCacheMiss(
    hashHex: string,
    forceFresh: boolean,
  ): Promise<ApiKeyRecord | null> {
    if (!forceFresh) return await this.findAndCache(hashHex);
    return await this.lookupFreshRecord(hashHex);
  }

  private async lookupFreshRecord(
    hashHex: string,
  ): Promise<ApiKeyRecord | null> {
    await this.requireLookupBudget();
    return await this.repository.findByHash(hashHex);
  }

  private async authenticatedRecord(
    record: ApiKeyRecord | null | undefined,
    environment: AihubEnvironment,
    clientIp?: string,
  ): Promise<AuthenticatedApiKey> {
    if (record?.status !== 'active') {
      if (clientIp === undefined) {
        recordRejected('auth');
        throw unauthorized();
      }
      throw await this.invalidCredential(clientIp);
    }
    const now = this.now();
    if (
      record.expiresAt !== null &&
      record.expiresAt.getTime() <= now.getTime()
    ) {
      if (clientIp === undefined) {
        recordRejected('auth');
        throw unauthorized();
      }
      throw await this.invalidCredential(clientIp);
    }
    if (record.organizationStatus !== 'active') {
      recordRejected('auth');
      throw organizationSuspended();
    }
    if (!record.allowedEnvironments.includes(environment)) {
      if (clientIp !== undefined)
        await this.failureCounter.recordFailure(clientIp).catch(() => 0);
      recordRejected('auth');
      this.logEnvironmentRefusal(record.apiKeyId);
      throw environmentNotAllowed();
    }
    this.touchLastUsedIfDue(record, now);
    return {
      organizationId: record.organizationId,
      apiKeyId: record.apiKeyId,
      ...(record.trialUserId === undefined
        ? {}
        : { trialUserId: record.trialUserId }),
      environment,
      scopes: effectiveScopes(record),
      rateLimitRpm: record.rateLimitRpm,
      ...(environment === AIHUB_ENVIRONMENT.sandbox
        ? {
            sandboxRateLimitRpm: Math.min(
              record.rateLimitRpm,
              SANDBOX_API_KEY_RATE_LIMIT_RPM,
            ),
          }
        : {}),
      maxConcurrent: record.maxConcurrent,
      monthlyRequestQuota: record.monthlyRequestQuota,
      hardStopOnQuota: record.hardStopOnQuota,
      allowedEnvironments: record.allowedEnvironments,
    };
  }

  private async getCachedRecord(
    hashHex: string,
  ): Promise<ApiKeyRecord | null | undefined> {
    try {
      return await this.cache.get(hashHex);
    } catch {
      return undefined;
    }
  }

  private touchLastUsedIfDue(record: ApiKeyRecord, usedAt: Date): void {
    const key = JSON.stringify([record.organizationId, record.apiKeyId]);
    const usedAtMs = usedAt.getTime();
    const previousTouchMs = this.recentLastUsedTouches.get(key);
    if (
      previousTouchMs !== undefined &&
      usedAtMs - previousTouchMs < API_KEY_LAST_USED_THROTTLE_MS
    ) {
      return;
    }

    if (previousTouchMs !== undefined) {
      this.recentLastUsedTouches.delete(key);
    }
    if (
      this.recentLastUsedTouches.size >= API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT
    ) {
      for (const [trackedKey, touchedAtMs] of this.recentLastUsedTouches) {
        if (usedAtMs - touchedAtMs >= API_KEY_LAST_USED_THROTTLE_MS) {
          this.recentLastUsedTouches.delete(trackedKey);
        }
      }
    }
    if (
      this.recentLastUsedTouches.size >= API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT
    ) {
      return;
    }
    this.recentLastUsedTouches.set(key, usedAtMs);
    void this.repository
      .touchLastUsed(record.organizationId, record.apiKeyId, usedAt)
      .catch(() => undefined);
  }

  // Stays non-async: the flight must be registered in lookupFlights before any
  // await, or a concurrent miss for the same key starts a second lookup.
  // oxlint-disable-next-line typescript/promise-function-async
  private findAndCache(hashHex: string): Promise<ApiKeyRecord | null> {
    const existing = this.lookupFlights.get(hashHex);
    if (existing !== undefined) {
      recordIdentityCacheCoalescedWait('api_key');
      return existing;
    }
    if (this.lookupFlights.size >= MAX_API_KEY_LOOKUP_FLIGHTS) {
      throw apiKeyLookupCapacityExceeded();
    }

    let flight: Promise<ApiKeyRecord | null>;
    flight = (async () => {
      await this.requireLookupBudget();
      const ticket = this.cache.beginPositiveFill();
      const record = await this.repository.findByHash(hashHex);
      if (record === null) {
        await this.cache.setMiss(hashHex).catch(() => undefined);
      } else {
        await this.cache.set(hashHex, record, ticket).catch(() => undefined);
      }
      return record;
    })().finally(() => {
      if (this.lookupFlights.get(hashHex) === flight) {
        this.lookupFlights.delete(hashHex);
      }
    });

    this.lookupFlights.set(hashHex, flight);
    return flight;
  }

  private async requireLookupBudget() {
    const decision = await this.failureCounter.consumeUncachedLookup();
    if (!decision.allowed) {
      recordRejected('rate_limit');
      throw lookupBudgetExhausted(decision.retryAfterMs ?? 60_000);
    }
    return decision;
  }

  private async getFailureCount(ip: string): Promise<number> {
    try {
      const count = await this.failureCounter.get(ip);
      return isUsableCount(count) ? count : AUTH_FAILURE_LIMIT;
    } catch {
      return AUTH_FAILURE_LIMIT;
    }
  }

  private async invalidCredential(ip: string): Promise<AppError> {
    let failures = AUTH_FAILURE_LIMIT;
    try {
      const recorded = await this.failureCounter.recordFailure(ip);
      failures = isUsableCount(recorded) ? recorded : AUTH_FAILURE_LIMIT;
    } catch {
      // Fail closed if the failure counter rejects rather than resetting to zero.
    }

    recordRejected('auth');
    return failures >= AUTH_FAILURE_LIMIT ? rateLimited() : unauthorized();
  }
}
