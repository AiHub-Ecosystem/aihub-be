import { randomUUID } from 'node:crypto';

import type { OperationId } from '@/catalog/operations/operation-id';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { RequestContext } from '@/common/request-context/request-context';
import { RedisConcurrencyLimiter } from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';
import { RedisGradedAdmission } from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import type {
  AdapterResponseFor,
  DispatchResult,
  OperationDispatcherPort,
  RequestFor,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import { createAdmissionGate } from '@/modules/gateway/graded-request/application/admission-gate.port';
import { GradedPipelineEngine } from '@/modules/gateway/graded-request/application/graded-pipeline-engine';
import type { GradedPipelineContext } from '@/modules/gateway/graded-request/application/graded-pipeline.port';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { GATEWAY_PROVIDERS } from '@/modules/gateway/infrastructure/gateway.providers';
import {
  GATEWAY_REDIS_READINESS,
  type GatewayRedisReadiness,
} from '@/modules/gateway/public/redis-readiness';
import type { RedisGatewayClient } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import type {
  IdempotencyExecution,
  IdempotencyExecutionInput,
  IdempotencyServicePort,
  IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import { RedisAuthFailureCounter } from '@/modules/identity/shared/infrastructure/redis/redis-auth-failure-counter';
import { UserAssertionVerifier } from '@/modules/identity/user-assertions/application/user-assertion-verifier';
import { JoseUserAssertionCrypto } from '@/modules/identity/user-assertions/infrastructure/jose-user-assertion-crypto';

import {
  FakeLogger,
  FakeRedis,
  createStore,
  redisUnavailableCount,
} from '../../support/identity/redis-identity.store.spec-support';
import {
  FakeKeyProvider,
  NOW,
  config,
  rsaFixture,
  token,
} from '../../support/identity/user-assertion-verifier.spec-support';

const REDIS_OOM_MESSAGE =
  "OOM command not allowed when used memory > 'maxmemory'.";

function oomError(): Error {
  return new Error(REDIS_OOM_MESSAGE);
}

class OomIdentityRedis extends FakeRedis {
  oom = true;

  override set(
    key: string,
    value: string,
    mode: 'EX',
    seconds: number,
    condition?: 'NX',
  ): Promise<'OK' | null> {
    if (this.oom) return Promise.reject(oomError());
    return super.set(key, value, mode, seconds, condition);
  }

  override incr(key: string): Promise<number> {
    if (this.oom) return Promise.reject(oomError());
    return super.incr(key);
  }

  override expire(key: string, seconds: number): Promise<number> {
    if (this.oom) return Promise.reject(oomError());
    return super.expire(key, seconds);
  }

  override eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    // Under noeviction OOM, read-only commands such as TIME keep answering
    // while scripts that allocate or mutate keys fail with OOM.
    if (
      this.oom &&
      !(
        script === "return tonumber(redis.call('TIME')[1])" &&
        numberOfKeys === 0
      )
    ) {
      return Promise.reject(oomError());
    }
    return super.eval(script, numberOfKeys, ...args);
  }
}

function gatewayReadinessFor(
  client: RedisGatewayClient,
): GatewayRedisReadiness {
  const provider = GATEWAY_PROVIDERS.find(
    (
      entry,
    ): entry is {
      provide: symbol;
      useFactory: (c: RedisGatewayClient) => GatewayRedisReadiness;
    } =>
      typeof entry === 'object' &&
      entry !== null &&
      'provide' in entry &&
      entry.provide === GATEWAY_REDIS_READINESS &&
      'useFactory' in entry,
  );
  if (provider === undefined) {
    throw new Error('GATEWAY_REDIS_READINESS provider not found');
  }
  return provider.useFactory(client);
}

function createOomGatewayClient(state: { oom: boolean }): RedisGatewayClient {
  return {
    waitUntilReady: async () => true,
    ping: async () => 'PONG',
    get: async () => null,
    set: async () => {
      if (state.oom) throw oomError();
      return 'OK';
    },
    incr: async () => {
      if (state.oom) throw oomError();
      return 1;
    },
    expire: async () => {
      if (state.oom) throw oomError();
      return 1;
    },
    eval: async () => {
      if (state.oom) throw oomError();
      return 1;
    },
    evalNumbers: async () => {
      if (state.oom) throw oomError();
      return [0, 1, 60_000, 0, 0, 0];
    },
    zrem: async () => 1,
    quit: async () => 'OK',
  };
}

async function ambiguousLookupBudgetCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_api_key_lookup_budget_ambiguous_total '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

describe('Redis reachable but refusing writes (noeviction OOM, #2773)', () => {
  it('fails Signed User Assertion at replay-marker reservation with retryable 503 IDENTITY_PROVIDER_UNAVAILABLE while /ready stays healthy, then recovers in the same process', async () => {
    const fixture = await rsaFixture();
    const identityRedis = new OomIdentityRedis();
    identityRedis.clock = NOW * 1_000;
    const store = createStore(identityRedis);
    const gatewayClient = createOomGatewayClient(identityRedis);
    const readiness = gatewayReadinessFor(gatewayClient);
    const verifier = new UserAssertionVerifier(
      new FakeKeyProvider(fixture.jwks),
      new JoseUserAssertionCrypto(),
      store,
      () => NOW,
      'production',
    );
    const signedAssertion = await token(fixture.privateKey, {
      expiration: NOW + 100,
      jti: `oom-assertion-${randomUUID()}`,
    });

    await expect(readiness.check()).resolves.toBeUndefined();
    await expect(
      verifier.verify({
        signedAssertion,
        organizationId: 'org_acme',
        config,
      }),
    ).rejects.toMatchObject({
      code: 'IDENTITY_PROVIDER_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });

    // Freeing memory restores replay reservation on the same instances.
    identityRedis.oom = false;
    await expect(
      verifier.verify({
        signedAssertion,
        organizationId: 'org_acme',
        config,
      }),
    ).resolves.toMatchObject({
      mode: 'signed_assertion',
      organizationId: 'org_acme',
    });
  });

  it('fails Declared User ID at graded admission with retryable 503 REDIS_UNAVAILABLE and zero provider dispatch, records degraded signals, and recovers in the same process', async () => {
    const state = { oom: true };
    const gatewayClient = createOomGatewayClient(state);
    const readiness = gatewayReadinessFor(gatewayClient);
    const logger = new FakeLogger();
    const operation = 'writing.task1.grade' as const;
    let dispatched = 0;

    const dispatcher: OperationDispatcherPort = {
      async dispatch<O extends OperationId>(
        dispatchedOperation: O,
        _input: RequestFor<O>,
        _context: RequestContext,
      ): Promise<DispatchResult<AdapterResponseFor<O>>> {
        dispatched += 1;
        return {
          operation: dispatchedOperation,
          data: {} as AdapterResponseFor<O>,
          downstreamMs: 1,
        };
      },
    };
    const passThroughIdempotency: IdempotencyServicePort = {
      execute: async <T>(
        input: IdempotencyExecutionInput,
        work: IdempotencyWork<T>,
      ): Promise<IdempotencyExecution<T>> => ({
        result: await work(input),
        replay: false,
      }),
    };
    const admissionGate = createAdmissionGate({
      admission: new RedisGradedAdmission(
        gatewayClient,
        () => NOW * 1_000,
        () => 0.5,
        logger,
      ),
      concurrencyLimiter: new RedisConcurrencyLimiter(
        gatewayClient,
        logger,
        () => 0.5,
      ),
      operationSuspension: { isSuspended: async () => false },
      recordSuspensionRefusal: () => undefined,
    });
    const engine = new GradedPipelineEngine(
      new GradingOrchestrator(dispatcher, passThroughIdempotency),
      {
        finalize: async () => 'landed',
        recordUndeliveredResponse: async () => undefined,
      },
      admissionGate,
      passThroughIdempotency,
      { count: async () => 0 },
    );

    const makeContext = (): GradedPipelineContext<typeof operation> => ({
      requestId: `req_${randomUUID()}`,
      receivedAt: new Date(NOW * 1_000),
      signal: new AbortController().signal,
      dispose: () => undefined,
      operation,
      authenticated: {
        organizationId: 'org_acme',
        apiKeyId: 'ak_acme',
        environment: 'production',
        scopes: ['writing.grade'],
        rateLimitRpm: 600,
        maxConcurrent: 2,
        monthlyRequestQuota: null,
        hardStopOnQuota: false,
        allowedEnvironments: ['production'],
      },
      identity: {
        userId: 'user_acme',
        organizationId: 'org_acme',
        scopes: [],
        mode: 'declared_id',
      },
      idempotencyKey: `key-${randomUUID()}`,
      metering: {
        evidence: {
          operation,
          organizationId: 'org_acme',
          apiKeyId: 'ak_acme',
          environment: 'production',
          settled: false,
        },
        setDimensions: () => undefined,
        addEvidence: () => undefined,
        markCompletionStarted: () => undefined,
        markCompletionSettled: () => undefined,
      },
      registerResponseCompletion: () => undefined,
      markAdmission: () => undefined,
      prepareInput: async () => ({
        input: {
          question: 'Describe the chart.',
          chart_type: 'Line Graph',
          essay: 'A clear response.',
          image_url: 'https://example.com/chart.png',
        },
      }),
    });

    const before = await redisUnavailableCount('graded_admission');
    await expect(readiness.check()).resolves.toBeUndefined();
    await expect(engine.execute(makeContext())).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      diagnostic: 'graded-admission-redis-unavailable',
    });
    expect(dispatched).toBe(0);
    expect(await redisUnavailableCount('graded_admission')).toBe(before + 1);
    expect(logger.warnings).toEqual([
      expect.objectContaining({
        event: 'redis_degraded',
        seam: 'graded_admission',
      }),
    ]);

    // Freeing memory restores admission and dispatch on the same instances.
    state.oom = false;
    await expect(engine.execute(makeContext())).resolves.toBeDefined();
    expect(dispatched).toBe(1);
    expect(logger.logs).toEqual([
      expect.objectContaining({
        event: 'redis_recovered',
        seam: 'graded_admission',
      }),
    ]);
  });

  it('fails uncached API-key lookup budget closed with 429 RATE_LIMITED on OOM write refusal, then allows lookups again after memory is freed', async () => {
    const identityRedis = new OomIdentityRedis();
    identityRedis.clock = NOW * 1_000;
    const logger = new FakeLogger();
    const counter = new RedisAuthFailureCounter(
      '',
      identityRedis,
      logger,
      () => identityRedis.clock,
    );
    const unavailableBefore = await redisUnavailableCount(
      'auth_failure_counter',
    );
    const ambiguousBefore = await ambiguousLookupBudgetCount();

    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: false,
      retryAfterMs: 10,
    });
    expect(await redisUnavailableCount('auth_failure_counter')).toBe(
      unavailableBefore + 1,
    );
    expect(await ambiguousLookupBudgetCount()).toBe(ambiguousBefore + 1);
    expect(logger.warnings).toEqual([
      expect.objectContaining({
        event: 'redis_degraded',
        seam: 'auth_failure_counter',
        reason: 'ambiguous API-key lookup budget result',
      }),
    ]);

    identityRedis.oom = false;
    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: true,
    });
    expect(logger.logs).toEqual([
      expect.objectContaining({
        event: 'redis_recovered',
        seam: 'auth_failure_counter',
      }),
    ]);
  });
});
