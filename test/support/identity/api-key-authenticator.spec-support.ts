import { getMetrics } from '@/common/observability/metrics/metrics';
import type {
  AuthenticatedApiKey as GatewayAuthenticatedApiKey,
  ResolvedUserIdentity as GatewayResolvedUserIdentity,
} from '@/modules/gateway/graded-request/application/graded-pipeline.port';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import type {
  ApiKeyCacheFillTicket,
  ApiKeyCachePort,
  ApiKeyRecord,
  ApiKeyRepositoryPort,
  AuthFailureCounterPort,
  AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type { ResolvedUserIdentity } from '@/modules/identity/user-assertions/application/user-identity-resolver.port';

export const VALID_KEY = `aihub_sk_${'A'.repeat(43)}`;

export async function rejectedAuthCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_rejected_total{reason="auth"} '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

export async function rejectedRateLimitCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_rejected_total{reason="rate_limit"} '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

export const activeRecord: ApiKeyRecord = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  organizationStatus: 'active',
  status: 'active',
  scopes: ['writing.grade'],
  entitlements: ['writing'],
  allowedEnvironments: ['development', 'production'],
  expiresAt: null,
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
};

export class FakeRepository implements ApiKeyRepositoryPort {
  calls = 0;
  touchCalls = 0;

  constructor(public record: ApiKeyRecord | null) {}

  findByHash(_hashHex: string): Promise<ApiKeyRecord | null> {
    this.calls += 1;
    return Promise.resolve(this.record);
  }

  touchLastUsed(
    _organizationId: string,
    _apiKeyId: string,
    _usedAt: Date,
  ): Promise<void> {
    this.touchCalls += 1;
    return Promise.resolve();
  }
}

export class FakeCache implements ApiKeyCachePort {
  value: ApiKeyRecord | null | undefined = undefined;
  getCalls = 0;
  setCalls = 0;
  missCalls = 0;
  fillTicketCalls = 0;
  setFreshUntil: number | undefined;
  issuedTicket: ApiKeyCacheFillTicket | undefined;
  setTicket: ApiKeyCacheFillTicket | undefined;

  beginPositiveFill(): ApiKeyCacheFillTicket {
    this.fillTicketCalls += 1;
    this.issuedTicket = {
      freshUntil: Date.now() + 60_000,
      elapsedFreshUntil: performance.now() + 60_000,
      invalidationSequence: 0,
    };
    return this.issuedTicket;
  }

  get(_hashHex: string): Promise<ApiKeyRecord | null | undefined> {
    this.getCalls += 1;
    return Promise.resolve(this.value);
  }

  set(
    _hashHex: string,
    record: ApiKeyRecord,
    ticket?: ApiKeyCacheFillTicket,
  ): Promise<void> {
    const freshUntil = ticket?.freshUntil;
    this.setCalls += 1;
    this.setTicket = ticket;
    this.setFreshUntil = freshUntil;
    this.value =
      freshUntil !== undefined && freshUntil <= Date.now() ? undefined : record;
    return Promise.resolve();
  }

  setMiss(_hashHex: string): Promise<void> {
    this.missCalls += 1;
    this.value = null;
    return Promise.resolve();
  }

  delete(_hashHex: string): Promise<void> {
    this.value = undefined;
    return Promise.resolve();
  }
}

export class FakeFailureCounter implements AuthFailureCounterPort {
  failures = 0;
  getCalls = 0;
  recordFailureCalls = 0;
  sandboxLookups = 0;
  sandboxLookupAllowed = true;
  uncachedLookups = 0;
  uncachedLookupAllowed = true;

  get(_ip: string): Promise<number> {
    this.getCalls += 1;
    return Promise.resolve(this.failures);
  }

  recordFailure(_ip: string): Promise<number> {
    this.recordFailureCalls += 1;
    this.failures += 1;
    return Promise.resolve(this.failures);
  }

  consumeSandboxKeyLookup(_hashHex: string): Promise<boolean> {
    this.sandboxLookups += 1;
    return Promise.resolve(this.sandboxLookupAllowed);
  }

  consumeUncachedLookup() {
    this.uncachedLookups += 1;
    return Promise.resolve(
      this.uncachedLookupAllowed
        ? { allowed: true as const }
        : {
            allowed: false as const,
            retryAfterMs: 45_000,
          },
    );
  }
}

export function createAuthenticator(
  record: ApiKeyRecord | null = activeRecord,
  now: () => Date = () => new Date(),
): {
  authenticator: ApiKeyAuthenticator;
  repository: FakeRepository;
  cache: FakeCache;
  failures: FakeFailureCounter;
  environmentRefusals: string[];
} {
  const repository = new FakeRepository(record);
  const cache = new FakeCache();
  const failures = new FakeFailureCounter();
  const environmentRefusals: string[] = [];

  return {
    authenticator: new ApiKeyAuthenticator(
      repository,
      cache,
      failures,
      now,
      (apiKeyId) => environmentRefusals.push(apiKeyId),
    ),
    repository,
    cache,
    failures,
    environmentRefusals,
  };
}

// Identity satisfies the shapes Gateway declares, without Gateway importing
// Identity. If either port drifts, one of these aliases becomes false and the
// assertion below stops compiling (#2056).
export type ApiKeyShapeSatisfies =
  AuthenticatedApiKey extends GatewayAuthenticatedApiKey ? true : false;
export type UserIdentityShapeSatisfies =
  ResolvedUserIdentity extends GatewayResolvedUserIdentity ? true : false;
