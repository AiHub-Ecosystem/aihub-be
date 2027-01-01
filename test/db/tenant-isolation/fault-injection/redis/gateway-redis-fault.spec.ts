import { randomUUID } from 'node:crypto';

import type Redis from 'ioredis';

import type { OperationId } from '@/catalog/operations/operation-id';
import { waitForBackgroundWork } from '@/common/http/runtime/background-work-tracker';
import type { RequestContext } from '@/common/request-context/request-context';
import { rateLimitWindow } from '@/modules/gateway/admission/application/rate-limit-window';
import {
  LEASE_REMOVAL_RETRY_MS,
  RedisConcurrencyLimiter,
} from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';
import { RedisGradedAdmission } from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import {
  RedisRateLimiter,
  organizationRateLimitKey,
} from '@/modules/gateway/admission/infrastructure/redis-rate-limiter';
import type {
  AdapterResponseFor,
  DispatchResult,
  OperationDispatcherPort,
  RequestFor,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import { createAdmissionGate } from '@/modules/gateway/graded-request/application/admission-gate.port';
import { GradedPipelineEngine } from '@/modules/gateway/graded-request/application/graded-pipeline-engine';
import { type GradedPipelineContext } from '@/modules/gateway/graded-request/application/graded-pipeline.port';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { ORGANIZATION_RETRY_BUDGET_POLICY } from '@/modules/gateway/graded-request/application/retry-budget-policy';
import {
  type RedisGatewayClient,
  createRedisGatewayClient,
} from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import type {
  IdempotencyExecution,
  IdempotencyExecutionInput,
  IdempotencyServicePort,
  IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import { quotaKeyForMonth } from '@/modules/metering/public/quota-counter';
import { createRedisMeteringClient } from '@/modules/metering/quota/infrastructure/redis-metering.client';
import { RedisQuotaCounter } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import { RedisQuotaSeeder } from '@/modules/metering/quota/infrastructure/redis-quota-seed';

import {
  createTenantIsolationRedis,
  createTenantIsolationRedisClients,
} from '../../fixtures';

import type {
  FaultMode,
  TcpFaultProxy,
} from '../../../../support/gateway/tcp-fault-proxy';
import {
  eventually,
  inflight,
  redisAnswers,
  redisThroughProxy,
  redisUnavailableCount,
  rejection,
  sandboxInflight,
  timed,
} from '../fault-targets';

// The gateway client's commandTimeout is 200 ms; a refusal must not wait out
// a reconnect or a stalled reply much longer than that.
const FAIL_FAST_BOUND_MS = 1_000;

const NOOP_LOGGER = { warn: () => undefined, log: () => undefined };

const REDIS_UNAVAILABLE = {
  code: 'REDIS_UNAVAILABLE',
  httpStatus: 503,
  retryable: true,
  // The hint is spread over [1 s, 2 s) (#1352).
  retryAfterMs: expect.closeTo(1_499.5, -3) as unknown,
};

let proxy: TcpFaultProxy;
let client: RedisGatewayClient;
let meteringClient: ReturnType<typeof createRedisMeteringClient>;
let raw: Redis;

function quotaCounter(): RedisQuotaCounter {
  if (meteringClient === undefined)
    throw new Error('Metering Redis client missing');
  return new RedisQuotaCounter(
    meteringClient,
    undefined,
    NOOP_LOGGER,
    new RedisQuotaSeeder(meteringClient, { billableCount: async () => 0 }),
  );
}

/**
 * Gateway and Metering hold separate connections through the proxy, and each
 * reconnects on its own backoff, so one answering says nothing of the other.
 */
async function proxiedClientsAnswer(): Promise<void> {
  await redisAnswers(client);
  await eventually(async () => {
    await meteringClient?.get('fault-injection-ready');
    return true;
  }, 10_000);
}

function organizationId(): string {
  return `org_redis_fault_${randomUUID().replaceAll('-', '')}`;
}

function gradedRequest(organization: string) {
  return {
    apiKeyId: `ak_${organization}`,
    rateLimitRpm: 600,
    organizationId: organization,
    requestId: `req_${randomUUID()}`,
    operation: 'writing.task2.grade' as const,
    environment: 'production' as const,
    monthlyRequestQuota: 1_000,
    hardStopOnQuota: false,
    retryBudgetPolicy: ORGANIZATION_RETRY_BUDGET_POLICY,
  };
}

function concurrencyRequest(
  organization: string,
  environment: 'production' | 'sandbox' = 'production',
) {
  return {
    organizationId: organization,
    maxConcurrent: 2,
    requestId: `req_${randomUUID()}`,
    environment,
  };
}

async function runOrganizationGradedRequest(
  organization: string,
  environment: 'production' | 'sandbox',
  limiter: RedisConcurrencyLimiter,
): Promise<boolean> {
  const operation = 'writing.task1.grade' as const;
  const requestId = `req_${randomUUID()}`;
  const signal = new AbortController().signal;
  const dispatchReached = new Error('dispatch reached');
  let admitted = false;
  const context: GradedPipelineContext<typeof operation> = {
    requestId,
    receivedAt: new Date(),
    signal,
    dispose: () => undefined,
    operation,
    authenticated: {
      organizationId: organization,
      apiKeyId: `ak_${organization}`,
      environment,
      scopes: ['writing.grade'],
      rateLimitRpm: 600,
      maxConcurrent: 2,
      monthlyRequestQuota: 1_000,
      hardStopOnQuota: false,
      allowedEnvironments: ['production', 'sandbox'],
    },
    identity: {
      userId: 'user_acme',
      organizationId: organization,
      scopes: [],
      mode: 'declared_id',
    },
    idempotencyKey: `key-${randomUUID()}`,
    metering: {
      evidence: {
        operation,
        organizationId: organization,
        apiKeyId: `ak_${organization}`,
        environment,
        settled: false,
      },
      setDimensions: () => undefined,
      addEvidence: () => undefined,
      markCompletionStarted: () => undefined,
      markCompletionSettled: () => undefined,
    },
    registerResponseCompletion: () => undefined,
    markAdmission: () => {
      admitted = true;
    },
    prepareInput: async () => ({
      input: {
        question: 'Describe the chart.',
        chart_type: 'Line Graph',
        essay: 'A clear response.',
        image_url: 'https://example.com/chart.png',
      },
    }),
  };
  const dispatcher: OperationDispatcherPort = {
    async dispatch<O extends OperationId>(
      _operation: O,
      _input: RequestFor<O>,
      _context: RequestContext,
    ): Promise<DispatchResult<AdapterResponseFor<O>>> {
      throw dispatchReached;
    },
  };
  const idempotency: IdempotencyServicePort = {
    async execute<T>(
      input: IdempotencyExecutionInput,
      work: IdempotencyWork<T>,
    ): Promise<IdempotencyExecution<T>> {
      return { result: await work(input), replay: false };
    },
  };
  const engine = new GradedPipelineEngine(
    new GradingOrchestrator(dispatcher, idempotency),
    {
      finalize: async () => 'landed',
      recordUndeliveredResponse: async () => undefined,
    },
    createAdmissionGate({
      admission: new RedisGradedAdmission(
        client,
        () => Date.now(),
        Math.random,
        NOOP_LOGGER,
        quotaCounter(),
      ),
      concurrencyLimiter: limiter,
      operationSuspension: { isSuspended: async () => false },
      recordSuspensionRefusal: () => undefined,
    }),
    idempotency,
    { count: async () => 0 },
  );

  try {
    await engine.execute(context);
  } catch (error) {
    if (error === dispatchReached) return admitted;
    throw error;
  }
  return false;
}

beforeAll(async () => {
  const target = await redisThroughProxy();
  proxy = target.proxy;
  const proxied = createRedisGatewayClient(target.url);
  if (proxied === undefined) throw new Error('Gateway Redis client missing');
  client = proxied;
  meteringClient = createRedisMeteringClient(target.url);
  if (meteringClient === undefined)
    throw new Error('Metering Redis client missing');
  raw = createTenantIsolationRedis();
  await Promise.all([proxiedClientsAnswer(), redisAnswers(raw)]);
});

afterEach(async () => {
  await proxy.setMode('normal');
  await proxiedClientsAnswer();
});

afterAll(async () => {
  await client.quit().catch(() => undefined);
  await meteringClient?.quit().catch(() => undefined);
  await raw.quit();
  await proxy.close();
});

describe.each<FaultMode>(['refuse', 'hang', 'slow'])(
  'gateway Redis seams while Redis is %s',
  (mode) => {
    it('refuses graded admission with a retryable 503 inside the bound, then admits again', async () => {
      const organization = organizationId();
      const counter = quotaCounter();
      await counter.read({ organizationId: organization });
      const admission = new RedisGradedAdmission(
        client,
        () => Date.now(),
        Math.random,
        NOOP_LOGGER,
        counter,
      );
      await redisAnswers(client);
      const before = await redisUnavailableCount('graded_admission');

      await proxy.setMode(mode);
      const outage = await timed(() =>
        admission.consume(gradedRequest(organization)),
      );

      expect(rejection(outage.result)).toMatchObject(REDIS_UNAVAILABLE);
      expect(outage.ms).toBeLessThan(FAIL_FAST_BOUND_MS);
      expect(await redisUnavailableCount('graded_admission')).toBeGreaterThan(
        before,
      );

      await proxy.setMode('normal');
      await proxiedClientsAnswer();
      await expect(
        admission.consume(gradedRequest(organization)),
      ).resolves.toMatchObject({ stage: 'admitted' });
    });

    it.each(['production', 'sandbox'] as const)(
      'admits a %s Organization request after concurrent outage attempts leave no leases',
      async (environment) => {
        const limiter = new RedisConcurrencyLimiter(client, NOOP_LOGGER);
        const organization = organizationId();
        await redisAnswers(client);
        const before = await redisUnavailableCount('concurrency');

        await proxy.setMode(mode);
        const outages = await Promise.all(
          Array.from({ length: 3 }, () =>
            timed(() =>
              limiter.acquire(concurrencyRequest(organization, environment)),
            ),
          ),
        );

        for (const outage of outages) {
          expect(rejection(outage.result)).toMatchObject(REDIS_UNAVAILABLE);
          expect(outage.ms).toBeLessThan(FAIL_FAST_BOUND_MS);
        }
        expect(await redisUnavailableCount('concurrency')).toBeGreaterThan(
          before,
        );

        // A slow or held acquire reaches Redis after the timeout and adds the
        // lease; only the limiter's background removal takes it out again.
        await proxy.setMode('normal');
        await redisAnswers(client);
        await waitForBackgroundWork(LEASE_REMOVAL_RETRY_MS * 3);
        expect(await inflight(raw, organization)).toBe(0);
        expect(await sandboxInflight(raw)).toBe(0);

        await expect(
          runOrganizationGradedRequest(organization, environment, limiter),
        ).resolves.toBe(true);
        expect(await inflight(raw, organization)).toBe(0);
        expect(await sandboxInflight(raw)).toBe(0);
      },
    );

    it('fails closed for non-graded rate limits, then admits after recovery', async () => {
      const limiter = new RedisRateLimiter('', client, NOOP_LOGGER);
      const organizationId = `org_${randomUUID()}`;
      const apiKeyId = `ak_${randomUUID()}`;
      await redisAnswers(client);
      const before = await redisUnavailableCount('rate_limit');

      await proxy.setMode(mode);
      const request = { organizationId, apiKeyId, rateLimitRpm: 2 };
      const outage = await timed(() => limiter.consume(request));

      expect(rejection(outage.result)).toMatchObject(REDIS_UNAVAILABLE);
      expect(outage.ms).toBeLessThan(FAIL_FAST_BOUND_MS);
      expect(await redisUnavailableCount('rate_limit')).toBeGreaterThan(before);

      await proxy.setMode('normal');
      await redisAnswers(client);
      await expect(limiter.consume(request)).resolves.toMatchObject({
        allowed: true,
      });
    });
  },
);

// Only a refused connection loses the release: a slow or held ZREM still
// reaches Redis once the link recovers, so it would pass without the fix.
it('frees a permit after Redis returns beyond the bounded retry attempts', async () => {
  const limiter = new RedisConcurrencyLimiter(client, NOOP_LOGGER);
  const organization = organizationId();
  await redisAnswers(client);
  const decision = await limiter.acquire({
    ...concurrencyRequest(organization),
    maxConcurrent: 1,
  });
  if (!decision.allowed) throw new Error('lease was not granted');
  expect(await inflight(raw, organization)).toBe(1);
  const failuresBefore = await redisUnavailableCount('concurrency');

  await proxy.setMode('refuse');
  const release = await timed(() => decision.lease.release());

  expect(rejection(release.result)).toMatchObject(REDIS_UNAVAILABLE);
  expect(release.ms).toBeLessThan(FAIL_FAST_BOUND_MS);
  expect(await inflight(raw, organization)).toBe(1);

  // One initial release failure plus six failed retries proves that cleanup
  // continues past the previous five-attempt limit.
  await eventually(
    async () =>
      (await redisUnavailableCount('concurrency')) > failuresBefore + 6,
    LEASE_REMOVAL_RETRY_MS * 12,
  );

  await proxy.setMode('normal');
  await redisAnswers(client);
  await eventually(
    async () => (await inflight(raw, organization)) === 0,
    LEASE_REMOVAL_RETRY_MS * 3,
  );

  const recovered = await limiter.acquire({
    ...concurrencyRequest(organization),
    maxConcurrent: 1,
  });
  expect(recovered.allowed).toBe(true);
  if (recovered.allowed) await recovered.lease.release();
  expect(await inflight(raw, organization)).toBe(0);
}, 20_000);

it.each([
  ['production', 'acquire'],
  ['sandbox', 'acquire'],
  ['production', 'release'],
  ['sandbox', 'release'],
] as const)(
  'keeps a newer %s permit when cleanup recovers after a failed %s',
  async (environment, failedOperation) => {
    const limiter = new RedisConcurrencyLimiter(client, NOOP_LOGGER);
    const direct = createTenantIsolationRedisClients();
    const replacementLimiter = new RedisConcurrencyLimiter(
      direct.gateway,
      NOOP_LOGGER,
    );
    const organization = organizationId();
    const request = concurrencyRequest(organization, environment);
    try {
      await direct.gateway.waitUntilReady(new AbortController().signal);
      let failure;
      if (failedOperation === 'acquire') {
        await proxy.setMode('slow');
        const pending = timed(() => limiter.acquire(request));
        await eventually(async () => (await inflight(raw, organization)) === 1);
        await proxy.setMode('refuse');
        failure = (await pending).result;
      } else {
        const held = await limiter.acquire(request);
        if (!held.allowed) throw new Error('initial permit refused');
        await proxy.setMode('refuse');
        failure = (await timed(() => held.lease.release())).result;
      }
      expect(rejection(failure)).toMatchObject(REDIS_UNAVAILABLE);

      // The lost reply left a member behind, but the failed cleanup means no
      // owner can renew or release it: the next acquire may reclaim the slot.
      const members = await raw.zrange(
        `aihub:v1:inflight:${organization}`,
        0,
        '-1',
      );
      const member = members[0];
      if (member === undefined) throw new Error('lost-reply hold missing');
      await raw.del(`aihub:v1:inflight-owner:${member}`);
      await raw.zadd(`aihub:v1:inflight:${organization}`, 0, member);
      if (environment === 'sandbox') {
        await raw.zadd('aihub:v1:inflight:sandbox', 0, member);
      }
      const replacement = await replacementLimiter.acquire(request);
      if (!replacement.allowed) throw new Error('replacement permit refused');
      try {
        await proxy.setMode('normal');
        await redisAnswers(client);
        await waitForBackgroundWork(LEASE_REMOVAL_RETRY_MS * 3);
        await expect(
          replacementLimiter.acquire({
            ...request,
            maxConcurrent: 1,
            requestId: 'req_over_cap',
          }),
        ).resolves.toMatchObject({ allowed: false });
        expect(await inflight(raw, organization)).toBe(1);
        expect(await sandboxInflight(raw)).toBe(
          environment === 'sandbox' ? 1 : 0,
        );
      } finally {
        await replacement.lease.release();
      }
    } finally {
      await limiter.onModuleDestroy();
      await replacementLimiter.onModuleDestroy();
      await direct.raw.quit();
    }
  },
);

it('does not replay a rate-limit mutation when reconnect follows a lost reply', async () => {
  const [seconds, micros] = await raw.time();
  const now = Number(seconds) * 1_000 + Math.floor(Number(micros) / 1_000);
  let organizationId: string;
  do {
    organizationId = `org_${randomUUID()}`;
  } while (rateLimitWindow(organizationId, now).resetInMs < 15_000);
  const request = {
    organizationId,
    apiKeyId: `ak_${randomUUID()}`,
    rateLimitRpm: 1,
  };
  const key = organizationRateLimitKey(organizationId);
  const limiter = new RedisRateLimiter('', client, NOOP_LOGGER);
  await raw.del(key);

  await proxy.setMode('slow');
  const pending = timed(() => limiter.consume(request));
  await eventually(async () => (await raw.hget(key, 'count')) === '1');
  await proxy.setMode('refuse');

  const result = await pending;
  expect(rejection(result.result)).toMatchObject(REDIS_UNAVAILABLE);

  await proxy.setMode('normal');
  await eventually(async () => (await client.ping()) === 'PONG');

  expect(await raw.hget(key, 'count')).toBe('1');
  await expect(limiter.consume(request)).resolves.toMatchObject({
    allowed: false,
  });
}, 10_000);

it('does not replay a quota increment when reconnect follows a lost reply', async () => {
  const redis = meteringClient;
  if (redis === undefined) throw new Error('Metering Redis missing');
  const organization = organizationId();
  const now = new Date();
  const key = quotaKeyForMonth(organization, now.toISOString().slice(0, 7));
  const counter = new RedisQuotaCounter(redis);
  await eventually(async () => (await redis.get(key)) === null, 10_000);
  await raw.set(key, '0');

  await proxy.setMode('slow');
  const pending = timed(() =>
    counter.increment({
      organizationId: organization,
      requestId: 'req_fault',
      occurredAt: now,
    }),
  );
  await eventually(async () => (await raw.get(key)) === '1');
  await proxy.setMode('refuse');

  const result = await pending;
  expect(result.result.status).toBe('rejected');

  await proxy.setMode('normal');
  await eventually(async () => (await redis.get(key)) !== null, 10_000);

  expect(await raw.get(key)).toBe('1');
}, 20_000);
