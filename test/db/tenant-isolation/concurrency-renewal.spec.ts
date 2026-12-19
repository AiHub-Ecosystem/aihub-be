import { randomUUID } from 'node:crypto';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { waitForBackgroundWork } from '@/common/http/runtime/background-work-tracker';
import { backgroundHardDeadlineMs } from '@/common/http/runtime/shutdown-budget';
import {
  ACQUIRE_CONCURRENCY_SCRIPT,
  CONCURRENCY_RENEWAL_INTERVAL_MS,
  CONCURRENCY_STALE_LEASE_MS,
} from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';
import { createAdmissionGate } from '@/modules/gateway/graded-request/application/admission-gate.port';
import { GradedPipelineEngine } from '@/modules/gateway/graded-request/application/graded-pipeline-engine';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';

import { concurrencyClock } from './concurrency-clock';
import { createTenantIsolationRedisClients } from './fixtures';

const clients = createTenantIsolationRedisClients();
const start = 2_000_000_000_000;

beforeAll(async () => {
  if (!(await clients.gateway.waitUntilReady(AbortSignal.timeout(5_000)))) {
    throw new Error('Redis did not become ready for concurrency renewal tests');
  }
});

beforeEach(() => {
  jest.useFakeTimers({ now: start, doNotFake: ['nextTick', 'setImmediate'] });
});

afterEach(() => {
  jest.useRealTimers();
});

afterAll(async () => {
  await clients.raw.quit();
});

it('counts Writing v2 through preparation, the 504, and its detached hard deadline', async () => {
  const { limiter, advanceTo, evalAtClock } = concurrencyClock(
    clients.gateway,
    start,
  );
  const operation = 'writing.v2.task2.grade';
  const timeout = OPERATION_CATALOG[operation].timeoutMs;
  // Keep this fixture on a longest keyed operation if the catalog changes.
  expect(timeout).toBe(
    Math.max(
      ...Object.values(OPERATION_CATALOG)
        .filter(({ idempotency }) => idempotency !== 'none')
        .map(({ timeoutMs }) => timeoutMs),
    ),
  );
  const preparationMs = timeout - 1_000;
  const hardDeadline = preparationMs + backgroundHardDeadlineMs(timeout);
  const organizationId = `org_${randomUUID()}`;
  const key = `aihub:v1:inflight:${organizationId}`;
  const prepared = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  const dispatched = Promise.withResolvers<number>();
  const finishWork = Promise.withResolvers<void>();
  const settling = Promise.withResolvers<void>();
  const finishSettlement = Promise.withResolvers<void>();
  const idempotency = new IdempotencyService(
    {
      reserve: async ({ requestId }) => ({ kind: 'claimed', requestId }),
      complete: async () => undefined,
      markFailed: async () => {
        settling.resolve();
        await finishSettlement.promise;
      },
      delete: async () => undefined,
      cleanupExpired: async () => 0,
    },
    () => Date.now(),
  );
  const engine = new GradedPipelineEngine(
    new GradingOrchestrator(
      {
        dispatch: async (_operation, _input, { deadlineAt }) => {
          dispatched.resolve(deadlineAt.getTime() - start);
          await finishWork.promise;
          throw new Error('test dispatch settled');
        },
      },
      idempotency,
    ),
    {
      finalize: async () => undefined,
      recordUndeliveredResponse: async () => undefined,
    },
    createAdmissionGate({
      admission: { consume: async () => ({ stage: 'admitted' }) },
      concurrencyLimiter: limiter,
      operationSuspension: { isSuspended: async () => false },
      recordSuspensionRefusal: () => undefined,
    }),
    idempotency,
    { count: async () => 0 },
  );
  const writing = engine.execute({
    operation,
    requestId: 'req_writing',
    receivedAt: new Date(),
    signal: new AbortController().signal,
    dispose: () => undefined,
    authenticated: {
      organizationId,
      apiKeyId: 'ak_writing',
      environment: 'production',
      allowedEnvironments: ['production'],
      scopes: ['writing.grade'],
      rateLimitRpm: 60,
      maxConcurrent: 1,
      monthlyRequestQuota: 100,
      hardStopOnQuota: true,
    },
    identity: {
      organizationId,
      userId: 'user_writing',
      scopes: [],
      mode: 'declared_id',
    },
    metering: {
      evidence: {
        operation,
        organizationId,
        apiKeyId: 'ak_writing',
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
    idempotencyKey: 'writing-423',
    prepareInput: async () => {
      preparing.resolve();
      await prepared.promise;
      return {
        input: { question: 'Discuss work.', topic: 'Work', essay: 'An essay.' },
      };
    },
  });
  const response = writing.catch((error: unknown) => error);
  const competing = {
    organizationId,
    requestId: 'req_other',
    maxConcurrent: 1,
  };

  try {
    await preparing.promise;
    await advanceTo(preparationMs);
    const [member] = await clients.raw.zrange(key, 0, '0');
    if (member === undefined) throw new Error('preparation permit missing');
    expect(Number(await clients.raw.zscore(key, member))).toBeGreaterThan(
      start,
    );
    prepared.resolve();
    expect(await dispatched.promise).toBe(hardDeadline);
    await advanceTo(timeout);
    expect(await response).toMatchObject({ httpStatus: 504 });

    await advanceTo(Math.max(timeout + 1, 135_001));
    // The pre-renewal acquire path uses the same pruning rule and sorted set.
    expect(
      await evalAtClock(
        ACQUIRE_CONCURRENCY_SCRIPT,
        2,
        key,
        'unused-owner',
        1,
        'req_legacy',
        135_000,
        'unused-token',
      ),
    ).toBe(0);
    await advanceTo(hardDeadline - 1);
    expect(hardDeadline - 1).toBeGreaterThan(CONCURRENCY_STALE_LEASE_MS);
    await expect(limiter.acquire(competing)).resolves.toMatchObject({
      allowed: false,
    });
    await advanceTo(hardDeadline);
    await settling.promise;
    const scoreAtHardDeadline = Number(await clients.raw.zscore(key, member));
    await advanceTo(hardDeadline + CONCURRENCY_RENEWAL_INTERVAL_MS);
    expect(Number(await clients.raw.zscore(key, member))).toBeGreaterThan(
      scoreAtHardDeadline,
    );
    await expect(limiter.acquire(competing)).resolves.toMatchObject({
      allowed: false,
    });
  } finally {
    prepared.resolve();
    finishWork.resolve();
    finishSettlement.resolve();
    await response;
    jest.useRealTimers();
    await waitForBackgroundWork(5_000);
  }

  const next = await limiter.acquire(competing);
  expect(next.allowed).toBe(true);
  if (next.allowed) await next.lease.release();
});

it('refreshes both Sandbox sets and makes an abandoned hold reclaimable after its last renewal', async () => {
  const { limiter, advanceTo } = concurrencyClock(clients.gateway, start);
  const request = {
    organizationId: `org_${randomUUID()}`,
    requestId: 'req_sandbox',
    maxConcurrent: 1,
    environment: 'sandbox',
  };
  const orgKey = `aihub:v1:inflight:${request.organizationId}`;
  const sandboxKey = 'aihub:v1:inflight:sandbox';
  const permit = await limiter.acquire(request);
  if (!permit.allowed) throw new Error('permit refused');
  let replacement: Awaited<ReturnType<typeof limiter.acquire>> | undefined;

  try {
    const [member] = await clients.raw.zrange(orgKey, 0, '0');
    if (member === undefined) throw new Error('permit missing');
    jest
      .spyOn(clients.gateway, 'eval')
      .mockRejectedValueOnce(new Error('transient Redis failure'));
    await advanceTo(30_000);
    expect(await clients.raw.zscore(orgKey, member)).toBe(String(start));
    const leaseKeys = [orgKey, sandboxKey, `aihub:v1:inflight-owner:${member}`];
    for (const key of leaseKeys) {
      expect(await clients.raw.pexpire(key, 10_000)).toBe(1);
    }
    await advanceTo(60_000);
    for (const key of [orgKey, sandboxKey]) {
      expect(await clients.raw.zscore(key, member)).toBe(
        String(start + 60_000),
      );
    }
    for (const key of leaseKeys) {
      expect(await clients.raw.pttl(key)).toBeGreaterThan(300_000);
    }

    const expiry = start + 60_000 + CONCURRENCY_STALE_LEASE_MS;
    // Jump without running timers, then let the late renewal reach Redis
    // exactly at expiry while the real owner-key TTL is still positive.
    jest.setSystemTime(expiry - 30_000);
    expect(await advanceTo(expiry - start)).toEqual([
      { status: 'fulfilled', value: 0 },
    ]);
    expect(await clients.raw.zscore(orgKey, member)).toBe(
      String(start + 60_000),
    );
    expect(await clients.raw.zscore(sandboxKey, member)).toBe(
      String(start + 60_000),
    );
    replacement = await limiter.acquire(request);
    if (!replacement.allowed) throw new Error('stale permit not reclaimed');
    await permit.lease.release();
    expect(await clients.raw.zscore(orgKey, member)).toBe(String(expiry));
    expect(await clients.raw.zscore(sandboxKey, member)).toBe(String(expiry));
  } finally {
    jest.restoreAllMocks();
    await permit.lease.release();
    if (replacement?.allowed === true) await replacement.lease.release();
  }
});

it('ignores a renewal from the previous owner after a synchronous refresh', async () => {
  const { limiter, advanceTo } = concurrencyClock(clients.gateway, start);
  const request = {
    organizationId: `org_${randomUUID()}`,
    requestId: 'req_refresh',
    maxConcurrent: 2,
  };
  const key = `aihub:v1:inflight:${request.organizationId}`;
  const first = await limiter.acquire(request);
  if (!first.allowed) throw new Error('permit refused');
  let latest: Awaited<ReturnType<typeof limiter.acquire>> | undefined;

  try {
    await advanceTo(15_000);
    latest = await limiter.acquire(request);
    if (!latest.allowed) throw new Error('refresh refused');
    expect(await advanceTo(30_000)).toEqual([
      { status: 'fulfilled', value: 0 },
    ]);
    const [member] = await clients.raw.zrange(key, 0, '0');
    if (member === undefined) throw new Error('permit missing');
    expect(await clients.raw.zscore(key, member)).toBe(String(start + 15_000));
  } finally {
    await first.lease.release();
    if (latest?.allowed === true) await latest.lease.release();
  }
});

it.each([true, false])(
  'keeps release final if the renewal write reaches Redis first: %s',
  async (renewalWritesFirst) => {
    const { limiter } = concurrencyClock(clients.gateway, start);
    const request = {
      organizationId: `org_${randomUUID()}`,
      requestId: 'req_race',
      maxConcurrent: 1,
    };
    const key = `aihub:v1:inflight:${request.organizationId}`;
    const permit = await limiter.acquire(request);
    if (!permit.allowed) throw new Error('permit refused');

    const send = clients.gateway.eval.bind(clients.gateway);
    const intercepted = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let renewal: Promise<number> | undefined;
    const spy = jest
      .spyOn(clients.gateway, 'eval')
      .mockImplementationOnce((...args) => {
        renewal = (async () => {
          if (renewalWritesFirst) {
            const result = await send(...args);
            intercepted.resolve();
            await resume.promise;
            return result;
          }
          intercepted.resolve();
          await resume.promise;
          return send(...args);
        })();
        return renewal;
      });

    try {
      await jest.advanceTimersByTimeAsync(CONCURRENCY_RENEWAL_INTERVAL_MS);
      if (renewal === undefined) throw new Error('renewal never attempted');
      await Promise.race([intercepted.promise, renewal]);
      await permit.lease.release();
      resume.resolve();
      await expect(renewal).resolves.toBe(renewalWritesFirst ? 1 : 0);
      expect(await clients.raw.zcard(key)).toBe(0);
    } finally {
      spy.mockRestore();
      resume.resolve();
      await Promise.allSettled([renewal, permit.lease.release()]);
    }
  },
);
