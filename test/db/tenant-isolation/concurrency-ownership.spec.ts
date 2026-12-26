import { Blob } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { ulid } from 'ulid';

import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import {
  CONCURRENCY_STALE_LEASE_MS,
  RedisConcurrencyLimiter,
} from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';
import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import type { CommandFor } from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import { ProcessSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/process-speaking-grading-job';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';

import { testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { concurrencyClock } from './concurrency-clock';
import { createTenantIsolationRedisClients } from './fixtures';

const clients = createTenantIsolationRedisClients();
const limiter = new RedisConcurrencyLimiter(clients.gateway, {
  warn: () => undefined,
  log: () => undefined,
});
const prisma = createFixturePrismaClient(testDatabaseUrl());
const repository = new PostgresSpeakingGradingJobRepository(
  prisma,
  releaseSandboxDispatchReservations,
  { read: async () => 0 },
);

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeAll(async () => {
  await clients.gateway.waitUntilReady(new AbortController().signal);
});

afterAll(async () => {
  await limiter.onModuleDestroy();
  await clients.raw.quit();
  await prisma.close();
});

it.each([0, 1] as const)(
  'keeps the dispatching claim counted when worker %i wins after recovery',
  async (winner) => {
    let now = new Date('2026-11-30T00:00:00Z');
    const job: NewSpeakingGradingJob = {
      jobId: `sgj_${ulid()}`,
      organizationId: `org_${ulid()}`,
      endUserId: 'learner',
      environment: 'production' as const,
      identityMode: 'signed_assertion',
      apiKeyId: 'ak_worker',
      maxConcurrent: 2,
      quotaTracked: false,
      quotaUnverified: false,
      audioAssetId: `aud_${ulid()}`,
      request: { part: 1, questionId: 'question-1' },
      createdAt: now,
    };
    await repository.create(job);
    const clockStart = 2_000_000_000_000;
    const { limiter: timedLimiter, advanceTo } = concurrencyClock(
      clients.gateway,
      clockStart,
    );
    const reading = [deferred(), deferred()] as const;
    const resumeRead = [deferred(), deferred()] as const;
    const dispatching = deferred();
    const settleDispatch = deferred();
    const finalizing = deferred();
    const settleFinalization = deferred();
    const downstreamSend = jest.fn();
    const dispatch = jest.fn(
      async <K extends OperationId>(command: CommandFor<K>) => {
        await command.onBeforeDownstreamSend?.();
        dispatching.resolve();
        downstreamSend();
        await settleDispatch.promise;
        throw new AppError({
          code: 'AI_SERVICE_UNAVAILABLE',
          message: 'test dispatch settled',
          retryable: true,
        });
      },
    );
    const worker = (index: 0 | 1) =>
      new ProcessSpeakingGradingJob({
        repository,
        queue: { enqueue: async () => undefined },
        concurrencyLimiter: timedLimiter,
        audioRepository: {
          findUpload: async () => ({
            kind: 'asset',
            asset: {
              assetId: job.audioAssetId,
              organizationId: job.organizationId,
              endUserId: job.endUserId,
              environment: job.environment,
              objectKey: 'test-audio',
              contentType: 'audio/wav',
              byteSize: 1_024,
              acceptedAt: now,
              retentionExpiresAt: new Date(now.getTime() + 86_400_000),
            },
          }),
        },
        audioStorage: {
          readObject: async () => {
            reading[index].resolve();
            await resumeRead[index].promise;
            return {
              blob: new Blob(['audio']),
              filename: 'audio.wav',
              contentType: 'audio/wav',
            };
          },
        },
        orchestrator: { execute: dispatch },
        meteringTelemetry: { recordWorkerDispatch: () => undefined },
        recordOutcome: () => undefined,
        finalizer: {
          finalize: async () => {
            finalizing.resolve();
            await settleFinalization.promise;
            return 'landed';
          },
          recordUndeliveredResponse: async () => undefined,
        },
        sandboxBudget: { release: async () => undefined },
        now: () => now,
      }).execute({ environment: job.environment });
    jest.useFakeTimers({
      now: clockStart,
      doNotFake: ['nextTick', 'setImmediate'],
    });
    const runs = [worker(0)];
    const request = {
      organizationId: job.organizationId,
      maxConcurrent: 2,
      requestId: 'req_other',
    };
    const orgKey = `aihub:v1:inflight:${job.organizationId}`;
    try {
      await reading[0].promise;
      await advanceTo(60_000);
      const [preparingMember] = await clients.raw.zrange(orgKey, 0, '0');
      if (preparingMember === undefined)
        throw new Error('Speaking preparation permit missing');
      expect(
        Number(await clients.raw.zscore(orgKey, preparingMember)),
      ).toBeGreaterThan(clockStart);
      now = new Date(
        now.getTime() + SPEAKING_GRADING_JOB_POLICY.claimLeaseMs + 1,
      );
      expect(await repository.releaseExpiredLeases(now)).toContainEqual({
        jobId: job.jobId,
        environment: 'production' as const,
      });
      const secondRun = worker(1);
      runs.push(secondRun);
      await reading[1].promise;
      await advanceTo(90_000);
      await expect(timedLimiter.acquire(request)).resolves.toMatchObject({
        allowed: false,
      });

      resumeRead[winner].resolve();
      await dispatching.promise;
      const loser = winner === 0 ? 1 : 0;
      resumeRead[loser].resolve();
      await (winner === 0 ? secondRun : runs[0]);
      const blocker = await timedLimiter.acquire(request);
      if (!blocker.allowed)
        throw new Error('released losing claim did not free its slot');
      try {
        await expect(
          timedLimiter.acquire({ ...request, requestId: 'req_over_cap' }),
        ).resolves.toMatchObject({ allowed: false });
        expect(downstreamSend).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ requestId: job.jobId }),
        );
        await advanceTo(360_000);
        settleDispatch.resolve();
        await finalizing.promise;
        const members = await clients.raw.zrange(orgKey, 0, '-1');
        const finalizingMember = members.find((member) =>
          member.includes(job.jobId),
        );
        if (finalizingMember === undefined)
          throw new Error('Speaking finalization permit missing');
        const previousScore = Number(
          await clients.raw.zscore(orgKey, finalizingMember),
        );
        await advanceTo(390_000);
        expect(
          Number(await clients.raw.zscore(orgKey, finalizingMember)),
        ).toBeGreaterThan(previousScore);
        await expect(
          timedLimiter.acquire({ ...request, requestId: 'req_over_cap' }),
        ).resolves.toMatchObject({ allowed: false });
        settleFinalization.resolve();
        await runs[winner];
        const next = await timedLimiter.acquire({
          ...request,
          requestId: 'req_after_settlement',
        });
        expect(next.allowed).toBe(true);
        if (next.allowed) await next.lease.release();
      } finally {
        await blocker.lease.release();
      }
    } finally {
      resumeRead.forEach((gate) => gate.resolve());
      settleDispatch.resolve();
      settleFinalization.resolve();
      await Promise.allSettled(runs);
      jest.useRealTimers();
    }
  },
);

it('refuses a second acquire for one live permit identity and keeps the first lease', async () => {
  // Inject only Redis time at its boundary: both accepted writes have exactly
  // the same millisecond score, so the score cannot serve as ownership.
  const limiter = new RedisConcurrencyLimiter({
    eval: (script, count, ...args) =>
      clients.gateway.eval(
        script.replace("redis.call('TIME')", "{'2000000000', '123000'}"),
        count,
        ...args,
      ),
  });
  const request = {
    organizationId: `org_${randomUUID()}`,
    requestId: 'req_refresh',
    maxConcurrent: 2,
  };
  const first = await limiter.acquire(request);
  if (!first.allowed) throw new Error('permit refused');
  await expect(limiter.acquire(request)).resolves.toMatchObject({
    allowed: false,
  });
  const stored = await clients.raw.zrange(
    `aihub:v1:inflight:${request.organizationId}`,
    0,
    '-1',
    'WITHSCORES',
  );
  expect(stored).toEqual([expect.any(String), '2000000000123']);
  const member = stored[0];
  if (member === undefined) throw new Error('refreshed member missing');
  const ownerTtl = await clients.raw.pttl(`aihub:v1:inflight-owner:${member}`);
  expect(ownerTtl).toBeGreaterThan(0);
  expect(ownerTtl).toBeLessThanOrEqual(CONCURRENCY_STALE_LEASE_MS);

  const other = await limiter.acquire({ ...request, requestId: 'req_other' });
  if (!other.allowed) throw new Error('second slot refused');
  await expect(
    limiter.acquire({ ...request, requestId: 'req_over_cap' }),
  ).resolves.toMatchObject({ allowed: false });

  await first.lease.release();
  const next = await limiter.acquire({ ...request, requestId: 'req_next' });
  expect(next.allowed).toBe(true);
  if (next.allowed) await next.lease.release();
  await other.lease.release();
});

it.each(['production', 'sandbox'] as const)(
  'keeps the previous %s hold when a refresh is refused at capacity',
  async (environment) => {
    const request = {
      organizationId: `org_${randomUUID()}`,
      requestId: 'req_at_cap',
      maxConcurrent: 1,
      environment,
    };
    const first = await limiter.acquire(request);
    if (!first.allowed) throw new Error('permit refused');
    await expect(limiter.acquire(request)).resolves.toMatchObject({
      allowed: false,
    });
    await expect(
      limiter.acquire({ ...request, requestId: 'req_other' }),
    ).resolves.toMatchObject({ allowed: false });
    await first.lease.release();
    const next = await limiter.acquire(request);
    expect(next.allowed).toBe(true);
    if (next.allowed) await next.lease.release();
  },
);

it.each(['production', 'sandbox'] as const)(
  'reclaims an abandoned %s hold at the stale boundary without granting its old owner release rights',
  async (environment) => {
    let time = 2_000_000_000_000;
    const timedLimiter = new RedisConcurrencyLimiter({
      eval: (script, count, ...args) =>
        clients.gateway.eval(
          script.replace(
            "redis.call('TIME')",
            `{${Math.floor(time / 1000)}, ${(time % 1000) * 1000}}`,
          ),
          count,
          ...args,
        ),
    });
    const request = {
      organizationId: `org_${randomUUID()}`,
      requestId: 'req_abandoned',
      maxConcurrent: 1,
      environment,
    };
    const abandoned = await timedLimiter.acquire(request);
    if (!abandoned.allowed) throw new Error('permit refused');
    time += CONCURRENCY_STALE_LEASE_MS - 1;
    await expect(timedLimiter.acquire(request)).resolves.toMatchObject({
      allowed: false,
    });
    time += 1;
    const replacement = await timedLimiter.acquire(request);
    if (!replacement.allowed) throw new Error('stale permit not reclaimed');
    await abandoned.lease.release();
    await expect(
      timedLimiter.acquire({ ...request, requestId: 'req_over_cap' }),
    ).resolves.toMatchObject({ allowed: false });
    expect(await clients.raw.zcard('aihub:v1:inflight:sandbox')).toBe(
      environment === 'sandbox' ? 1 : 0,
    );
    await replacement.lease.release();
    expect(
      await clients.raw.zcard(`aihub:v1:inflight:${request.organizationId}`),
    ).toBe(0);
    expect(await clients.raw.zcard('aihub:v1:inflight:sandbox')).toBe(0);
  },
);

it('shares the Sandbox ceiling across Organizations even when they use the same request ID', async () => {
  const requests = Array.from({ length: 10 }, () => ({
    organizationId: `org_${randomUUID()}`,
    requestId: 'req_shared',
    maxConcurrent: 99,
    environment: 'sandbox' as const,
  }));
  const extra = {
    organizationId: `org_${randomUUID()}`,
    requestId: 'req_shared',
    maxConcurrent: 99,
    environment: 'sandbox' as const,
  };
  const holds = [];
  try {
    for (const request of requests) {
      const decision = await limiter.acquire(request);
      if (!decision.allowed) throw new Error('Sandbox slot refused');
      holds.push(decision.lease);
    }
    await expect(limiter.acquire(extra)).resolves.toMatchObject({
      allowed: false,
    });
    const released = holds.shift();
    if (released === undefined) throw new Error('Sandbox hold missing');
    await released.release();
    const next = await limiter.acquire(extra);
    expect(next.allowed).toBe(true);
    if (next.allowed) holds.push(next.lease);
  } finally {
    await Promise.all(holds.map((hold) => hold.release()));
  }
});

it('counts legacy members in the shared zset and survives legacy raw-ID removal', async () => {
  const request = {
    organizationId: `org_${randomUUID()}`,
    requestId: 'req_legacy',
    maxConcurrent: 2,
  };
  const key = `aihub:v1:inflight:${request.organizationId}`;
  // N-1's unchanged acquire algorithm, retained here as the rollout fixture.
  const legacyScript = `
local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)
local stale_ms = tonumber(ARGV[3])
local ttl_seconds = math.ceil(stale_ms / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now_ms - stale_ms)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then
  redis.call('EXPIRE', KEYS[1], ttl_seconds)
  return 0
end
redis.call('ZADD', KEYS[1], now_ms, ARGV[2])
redis.call('EXPIRE', KEYS[1], ttl_seconds)
return 1
`;
  expect(
    await clients.gateway.eval(
      legacyScript,
      1,
      key,
      2,
      request.requestId,
      CONCURRENCY_STALE_LEASE_MS,
    ),
  ).toBe(1);
  const current = await limiter.acquire(request);
  if (!current.allowed) throw new Error('new permit refused');
  await expect(
    limiter.acquire({ ...request, requestId: 'req_over_cap' }),
  ).resolves.toMatchObject({ allowed: false });
  expect(
    await clients.gateway.eval(
      legacyScript,
      1,
      key,
      2,
      'req_old_over_cap',
      CONCURRENCY_STALE_LEASE_MS,
    ),
  ).toBe(0);
  await clients.raw.zrem(key, request.requestId);
  await expect(
    limiter.acquire({
      ...request,
      maxConcurrent: 1,
      requestId: 'req_over_cap',
    }),
  ).resolves.toMatchObject({ allowed: false });
  await current.lease.release();
  expect(await clients.raw.zcard(key)).toBe(0);
});
