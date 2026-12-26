import { createServer } from 'node:http';

import type Redis from 'ioredis';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import type {
  AiServiceRecoveryPhase,
  AiServiceRecoveryPhases,
} from '@/config/ai-service-recovery-ramp';
import { speakingV2QuestionGradingAdapter } from '@/downstream/speaking/speaking-v2.adapters';
import { task1GradeAdapter } from '@/downstream/writing/task1-grade.adapter';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { GRADIENT2_DEFAULT_CONFIG } from '@/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter';
import {
  AI_SERVICE_RECOVERY_KEY_PATTERN,
  type AiServiceRecoveryRedisClient,
  RECOVERY_OPEN_TOKEN_TTL_MS,
  RedisAiServiceRecoveryGate,
} from '@/modules/gateway/dispatch/infrastructure/protection/redis-ai-service-recovery-gate';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { ProcessSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/process-speaking-grading-job';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type { SpeakingGradingJobRepositoryPort } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

import { fixtureJson } from '../../support/fixtures/json-fixtures';
import { listenOnLoopback } from '../../support/gateway/downstream-circuit-breakers.spec-support';
import {
  fakeDispatchAttempts,
  fakeSandboxBudget,
  gradeInput,
} from '../../support/gateway/http-operation-dispatcher.spec-support';
import { createHttpOperationDispatcher } from '../../support/gateway/http-operation-dispatcher.testing';
import {
  asset as speakingAsset,
  audio as speakingAudio,
  job as speakingJob,
} from '../../support/speaking/process-speaking-grading-job.spec-support';
import { openFlushedSandboxRedis } from '../shared/fixtures/flushed-sandbox-redis';

const task1Fixture = fixtureJson('ai-writing', 'grade-task1.response.json');
const speakingProviderResult = (() => {
  const body = fixtureJson('ai-speaking', 'grading-v2-question-post.200.json');
  const priorities = fixtureJson(
    'ai-speaking',
    'grading-v2-error-priority.provider-sample.json',
  );
  if (
    typeof body !== 'object' ||
    body === null ||
    !('data' in body) ||
    typeof body.data !== 'object' ||
    body.data === null ||
    typeof priorities !== 'object' ||
    priorities === null ||
    !('question_result' in priorities)
  ) {
    throw new Error('Speaking fixtures must contain data and priorities');
  }
  return {
    ...body,
    data: { ...body.data, error_priority: priorities.question_result },
  };
})();
const phases = {
  'ai-writing': [
    { ratePerSecond: 20, burst: 2, minObservationMs: 60 },
    { ratePerSecond: 100, burst: 3, minObservationMs: 60 },
  ],
} satisfies Record<string, readonly AiServiceRecoveryPhase[]>;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function gateClient(client: Redis): AiServiceRecoveryRedisClient {
  return {
    eval: (script, numberOfKeys, ...args) =>
      client.eval(script, numberOfKeys, ...args),
    on: (event) => {
      client.on(event, () => undefined);
      return client;
    },
    disconnect: () => client.disconnect(),
  };
}

let redis: Redis;
const extraClients: Redis[] = [];

function duplicateRedis(): Redis {
  const client = redis.duplicate({ enableOfflineQueue: true });
  extraClients.push(client);
  return client;
}

async function redisNowMs(client: Redis): Promise<number> {
  const [seconds, microseconds] = await client.time();
  return Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
}

beforeAll(async () => {
  redis = await openFlushedSandboxRedis();
});

beforeEach(async () => {
  await redis.flushdb();
});

afterAll(async () => {
  for (const client of extraClients) client.disconnect();
  await redis.quit();
});

function gateOn(client: Redis): RedisAiServiceRecoveryGate {
  return new RedisAiServiceRecoveryGate('', phases, gateClient(client));
}

function scriptedGate(client: AiServiceRecoveryRedisClient) {
  return new RedisAiServiceRecoveryGate('', phases, client);
}

const WRITING_KEY = 'aihub:breaker-recovery:{ai-writing}:state';

const SLOT_LIMITER_CONFIG = {
  ...GRADIENT2_DEFAULT_CONFIG,
  initialLimit: 20,
  minLimit: 20,
  maxLimit: 20,
};

function createRealSlot(origin: string, phases: AiServiceRecoveryPhases) {
  const gate = new RedisAiServiceRecoveryGate(
    '',
    phases,
    gateClient(duplicateRedis()),
  );
  const client = new DownstreamHttpClient(
    origin,
    undefined,
    {},
    SLOT_LIMITER_CONFIG,
    undefined,
    gate,
  );
  const breakers = new DownstreamCircuitBreakers(() => 0, gate);
  const dispatcher = createHttpOperationDispatcher(
    client,
    { mint: async () => 'internal-token' },
    [task1GradeAdapter],
    fakeDispatchAttempts().recorder,
    fakeSandboxBudget(),
    undefined,
    () => 0,
    breakers,
  );
  return { gate, client, breakers, dispatcher };
}

function dispatchWritingTask1(
  slot: ReturnType<typeof createRealSlot>,
  requestId: string,
  organizationId: string,
) {
  return slot.dispatcher.dispatch(
    'writing.task1.grade',
    gradeInput,
    createRequestContext({
      requestId,
      receivedAt: new Date(),
      deadlineMs: 60_000,
      organizationId,
      userId: 'student-1',
      identityMode: 'declared_id',
      environment: 'production',
      scopes: ['speaking.grade'],
    }),
  );
}

describe('Shared AI Service recovery ramp coordination in Redis', () => {
  it('shares one pool per AI Service across instances and advances or resets only from current permits', async () => {
    const clientA = duplicateRedis();
    const clientB = duplicateRedis();
    const gateA = gateOn(clientA);
    const gateB = gateOn(clientB);

    // Missing state initializes at the lowest phase with zero tokens. A second
    // fresh process restarts the lowest shared phase without adding tokens, so
    // at the same instant it is refused too.
    await expect(gateA.acquire('ai-writing')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 50,
    });
    const fromBFresh = await gateB.acquire('ai-writing');
    expect(fromBFresh).toMatchObject({ allowed: false });
    if (fromBFresh.allowed) throw new Error('expected a refusal');
    expect(fromBFresh.retryAfterMs).toBeGreaterThan(0);
    expect(fromBFresh.retryAfterMs).toBeLessThanOrEqual(50);
    // real-timer-ok: the shared bucket refills from Redis wall time.
    await sleep(150);
    const fromB = await gateB.acquire('ai-writing');
    expect(fromB).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });
    const fromA = await gateA.acquire('ai-writing');
    expect(fromA).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });
    if (!fromB.allowed || !fromA.allowed) throw new Error('expected permits');
    await expect(gateB.acquire('ai-writing')).resolves.toMatchObject({
      allowed: false,
    });
    // One key per protected pool, with no tier, slot or operation in the name.
    expect(await redis.keys(AI_SERVICE_RECOVERY_KEY_PATTERN)).toEqual([
      'aihub:breaker-recovery:{ai-writing}:state',
    ]);
    await expect(gateB.readCoordinatorSnapshot()).resolves.toEqual([
      {
        downstream: 'ai-writing',
        active: true,
        phase: 0,
        admittedTotal: 2,
        ratePerSecond: 20,
        burst: 2,
      },
    ]);

    // A success admitted in the current phase lets time advance one phase;
    // the other instance observes the shared advance and the old phase's
    // accrued tokens are credited before the phase moves on.
    await gateA.reportOutcome(fromA.permit, 'success');
    // real-timer-ok: the observation period and token bucket use Redis wall time.
    await sleep(150);
    const phaseOne = await gateB.acquire('ai-writing');
    expect(phaseOne).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 1, recovery: true },
    });
    if (!phaseOne.allowed) throw new Error('expected a phase-one permit');
    await expect(gateA.readCoordinatorSnapshot()).resolves.toMatchObject([
      { downstream: 'ai-writing', active: true, phase: 1, admittedTotal: 3 },
    ]);

    // A provider failure during recovery returns the pool to the lowest phase
    // with no banked tokens, under a new generation.
    await gateB.reportOutcome(phaseOne.permit, 'provider_failure');
    const refusedAfterReset = await gateA.acquire('ai-writing');
    expect(refusedAfterReset).toMatchObject({ allowed: false });
    if (refusedAfterReset.allowed) throw new Error('expected a refusal');
    expect(refusedAfterReset.retryAfterMs).toBeGreaterThan(0);
    expect(refusedAfterReset.retryAfterMs).toBeLessThanOrEqual(50);
    await expect(gateB.readCoordinatorSnapshot()).resolves.toMatchObject([
      { downstream: 'ai-writing', active: true, phase: 0, admittedTotal: 3 },
    ]);

    // A late success from the earlier recovery cannot set the new generation's
    // phase success, so time alone still does not advance the phase.
    await gateA.reportOutcome(phaseOne.permit, 'success');
    // real-timer-ok: the shared bucket refills from Redis wall time.
    await sleep(150);
    const next = await gateA.acquire('ai-writing');
    expect(next).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });
    if (!next.allowed) throw new Error('expected a lowest-phase permit');
    await expect(gateB.readCoordinatorSnapshot()).resolves.toMatchObject([
      { downstream: 'ai-writing', active: true, phase: 0, admittedTotal: 4 },
    ]);

    // A current success, time and the next acquire complete the ramp; steady
    // admission then counts permits without a shared token cap and without
    // counting them as recovery admissions.
    await gateA.reportOutcome(next.permit, 'success');
    // real-timer-ok: the observation period and token bucket use Redis wall time.
    await sleep(150);
    const secondPhase = await gateB.acquire('ai-writing');
    expect(secondPhase).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 1, recovery: true },
    });
    if (!secondPhase.allowed) throw new Error('expected phase-one permit');
    await gateB.reportOutcome(secondPhase.permit, 'success');
    // real-timer-ok: the observation period uses Redis wall time.
    await sleep(150);
    const steady = await gateA.acquire('ai-writing');
    expect(steady).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 2, recovery: false },
    });
    const steadyAgain = await gateB.acquire('ai-writing');
    expect(steadyAgain).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 2, recovery: false },
    });
    await expect(gateA.readCoordinatorSnapshot()).resolves.toEqual([
      {
        downstream: 'ai-writing',
        active: false,
        phase: 2,
        admittedTotal: 5,
        ratePerSecond: 0,
        burst: 0,
      },
    ]);

    gateA.onModuleDestroy();
    gateB.onModuleDestroy();
  });

  it('holds recovery at the lowest phase while a breaker is open and resumes only after its probe closes', async () => {
    const clientA = duplicateRedis();
    const clientB = duplicateRedis();
    const gateA = gateOn(clientA);
    const gateB = gateOn(clientB);

    // Missing state initializes at the lowest phase with zero tokens; after a
    // refill the first candidate dispatch spends one permit during recovery.
    await expect(gateA.acquire('ai-writing')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 50,
    });
    // real-timer-ok: the shared bucket refills from Redis wall time.
    await sleep(150);
    const candidate = await gateA.acquire('ai-writing');
    expect(candidate).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });
    if (!candidate.allowed) throw new Error('expected candidate permit');
    const preOpenPermit = candidate.permit;

    // Both slots' breakers open during a cutover; recovery restarts at the
    // lowest phase with zero tokens and the earlier permit is fenced.
    await gateB.noteBreakerOpened('ai-writing', 'old-slot');
    await gateB.noteBreakerOpened('ai-writing', 'new-slot');
    const refusedWhileOpen = await gateA.acquire('ai-writing');
    expect(refusedWhileOpen).toMatchObject({ allowed: false });
    if (refusedWhileOpen.allowed) throw new Error('expected a refusal');
    expect(refusedWhileOpen.retryAfterMs).toBeLessThanOrEqual(50);
    await gateA.reportOutcome(preOpenPermit, 'success');
    // real-timer-ok: the shared bucket refills from Redis wall time.
    await sleep(150);
    const probe = await gateB.acquire('ai-writing');
    expect(probe).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });
    if (!probe.allowed) throw new Error('expected probe permit');
    await gateB.reportOutcome(probe.permit, 'success');

    // A success and the minimum observation still cannot advance while either
    // slot's breaker remains open.
    // real-timer-ok: the observation period uses Redis wall time.
    await sleep(150);
    const waiting = await gateA.acquire('ai-writing');
    expect(waiting).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });
    await gateB.noteBreakerClosed('ai-writing', 'old-slot');
    // real-timer-ok: the observation period uses Redis wall time.
    await sleep(150);
    const stillWaiting = await gateA.acquire('ai-writing');
    expect(stillWaiting).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });

    // Closing the last open breaker restarts the phase clock and releases the
    // wait; the next acquire after the observation period advances exactly one
    // phase.
    await gateB.noteBreakerClosed('ai-writing', 'new-slot');
    // real-timer-ok: the observation period uses Redis wall time.
    await sleep(150);
    const advanced = await gateA.acquire('ai-writing');
    expect(advanced).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 1, recovery: true },
    });

    // A rollback restarts the old slot as a fresh process: it never adds
    // tokens and overlapping slots share the lowest phase's burst.
    const rolledBack = gateOn(duplicateRedis());
    const firstAfterRollback = await rolledBack.acquire('ai-writing');
    expect(firstAfterRollback).toMatchObject({
      allowed: true,
      permit: { pool: 'ai-writing', phase: 0, recovery: true },
    });
    // real-timer-ok: the shared bucket refills from Redis wall time.
    await sleep(150);
    const overlapping = await Promise.all([
      gateA.acquire('ai-writing'),
      gateB.acquire('ai-writing'),
      rolledBack.acquire('ai-writing'),
    ]);
    const admittedOverlapping = overlapping.filter(
      (decision) => decision.allowed,
    );
    const refusedOverlapping = overlapping.filter(
      (decision) => !decision.allowed,
    );
    expect(admittedOverlapping).toHaveLength(2);
    expect(refusedOverlapping).toHaveLength(1);
    for (const decision of admittedOverlapping) {
      expect(decision).toMatchObject({
        permit: { pool: 'ai-writing', phase: 0, recovery: true },
      });
    }

    gateA.onModuleDestroy();
    gateB.onModuleDestroy();
    rolledBack.onModuleDestroy();
  });

  it('keeps three fresh processes starting together within one shared burst and rate', async () => {
    const burst = 1;
    const rate = 20;
    const clockClient = duplicateRedis();
    const gates = [
      gateOn(duplicateRedis()),
      gateOn(duplicateRedis()),
      gateOn(duplicateRedis()),
    ];
    const startedAt = await redisNowMs(clockClient);
    const initial = await Promise.all(
      gates.map((gate) => gate.acquire('ai-writing')),
    );
    expect(initial.every((decision) => !decision.allowed)).toBe(true);
    let allowed = 0;
    let index = 0;
    const runUntil = startedAt + 180;
    while ((await redisNowMs(clockClient)) < runUntil) {
      const gate = gates[index % gates.length];
      index += 1;
      if (gate === undefined) break;
      const decision = await gate.acquire('ai-writing');
      if (decision.allowed) {
        allowed += 1;
      } else {
        // real-timer-ok: poll the shared bucket while it refills at the configured rate.
        await sleep(2);
      }
    }
    const endedAt = await redisNowMs(clockClient);
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThanOrEqual(
      burst + (rate * (endedAt - startedAt)) / 1000 + 0.001,
    );
    for (const gate of gates) gate.onModuleDestroy();
    clockClient.disconnect();
  });

  it('stores open holds with an expiry, renews them on reopen, prunes expired holds, and keeps them across a fresh process', async () => {
    const client = duplicateRedis();
    const gate = gateOn(client);
    await gate.noteBreakerOpened('ai-writing', 'slot-a');
    const firstStored = await redis.hget(WRITING_KEY, 'open_tokens');
    expect(firstStored).toMatch(/^slot-a:\d+$/);
    const firstExpiry = Number(firstStored?.split(':')[1]);
    const nowMs = await redisNowMs(client);
    expect(firstExpiry - nowMs).toBeLessThanOrEqual(RECOVERY_OPEN_TOKEN_TTL_MS);
    expect(firstExpiry - nowMs).toBeGreaterThan(
      RECOVERY_OPEN_TOKEN_TTL_MS - 10_000,
    );

    // Reopening the same breaker renews its hold instead of duplicating it.
    // real-timer-ok: let Redis wall time move so the renewed expiry is strictly later.
    await sleep(20);
    await gate.noteBreakerOpened('ai-writing', 'slot-a');
    const renewedStored = await redis.hget(WRITING_KEY, 'open_tokens');
    expect(renewedStored).toMatch(/^slot-a:\d+$/);
    const renewedExpiry = Number(renewedStored?.split(':')[1]);
    expect(renewedExpiry).toBeGreaterThan(firstExpiry);

    // A fresh process restarts the lowest phase without clearing the hold.
    const freshGate = gateOn(duplicateRedis());
    await freshGate.acquire('ai-writing');
    expect(await redis.hget(WRITING_KEY, 'open_tokens')).toBe(renewedStored);
    expect(await redis.hget(WRITING_KEY, 'phase')).toBe('0');

    // An expired hold is pruned by the next acquire and only removes its wait.
    await redis.hset(
      WRITING_KEY,
      'open_tokens',
      `slot-a:${renewedExpiry},stale:1`,
    );
    await gate.acquire('ai-writing');
    expect(await redis.hget(WRITING_KEY, 'open_tokens')).toBe(
      `slot-a:${renewedExpiry}`,
    );

    gate.onModuleDestroy();
    freshGate.onModuleDestroy();
  });

  it('fails closed once without replaying when Redis is unavailable or replies malformed', async () => {
    // Missing state initializes at the lowest phase with zero tokens.
    const missingStateGate = gateOn(duplicateRedis());
    await expect(missingStateGate.acquire('ai-writing')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 50,
    });
    await expect(
      missingStateGate.readCoordinatorSnapshot(),
    ).resolves.toMatchObject([
      { downstream: 'ai-writing', active: true, phase: 0, admittedTotal: 0 },
    ]);
    missingStateGate.onModuleDestroy();

    // A Redis error refuses with the outage retry hint and is not replayed:
    // the second call would succeed if the gate retried the timed-out script.
    let failingCalls = 0;
    const failing = scriptedGate({
      eval: async () => {
        failingCalls += 1;
        throw new Error('command timed out');
      },
      on: () => undefined,
      disconnect: () => undefined,
    });
    await expect(failing.acquire('ai-writing')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 5_000,
    });
    expect(failingCalls).toBe(1);
    await expect(failing.readCoordinatorSnapshot()).resolves.toEqual([]);
    await expect(
      failing.reportOutcome(
        { pool: 'ai-writing', generation: 1, phase: 0, recovery: true },
        'success',
      ),
    ).resolves.toBeUndefined();

    // A malformed acquire reply and a malformed snapshot both fail closed.
    let malformedCalls = 0;
    const malformed = scriptedGate({
      eval: async () => {
        malformedCalls += 1;
        return ['not-a-decision'];
      },
      on: () => undefined,
      disconnect: () => undefined,
    });
    await expect(malformed.acquire('ai-writing')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 5_000,
    });
    expect(malformedCalls).toBe(1);
    await expect(malformed.readCoordinatorSnapshot()).resolves.toEqual([]);
    expect(malformedCalls).toBe(2);
  });

  it('matches gateway admissions to controlled downstream receipts across slots and tiers', async () => {
    const transportPhases = {
      'ai-writing': [
        { ratePerSecond: 10, burst: 1, minObservationMs: 60 },
        { ratePerSecond: 10, burst: 1, minObservationMs: 60 },
      ],
    } satisfies Record<string, readonly AiServiceRecoveryPhase[]>;
    let receipts = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        receipts += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(task1Fixture));
      });
    });
    const origin = await listenOnLoopback(server);
    const gateA = new RedisAiServiceRecoveryGate(
      '',
      transportPhases,
      gateClient(duplicateRedis()),
    );
    const gateB = new RedisAiServiceRecoveryGate(
      '',
      transportPhases,
      gateClient(duplicateRedis()),
    );
    const limiterConfig = {
      ...GRADIENT2_DEFAULT_CONFIG,
      initialLimit: 20,
      minLimit: 20,
      maxLimit: 20,
    };
    const createSlot = (gate: RedisAiServiceRecoveryGate) => {
      const client = new DownstreamHttpClient(
        origin,
        undefined,
        {},
        limiterConfig,
        undefined,
        gate,
      );
      const breakers = new DownstreamCircuitBreakers(() => 0, gate);
      const attempts = fakeDispatchAttempts();
      const dispatcher = createHttpOperationDispatcher(
        client,
        { mint: async () => 'internal-token' },
        [task1GradeAdapter],
        attempts.recorder,
        fakeSandboxBudget(),
        undefined,
        () => 0,
        breakers,
      );
      return { client, breakers, attempts, dispatcher };
    };
    const slotA = createSlot(gateA);
    const slotB = createSlot(gateB);
    const task1 = (
      slot: ReturnType<typeof createSlot>,
      environment: 'production' | 'sandbox',
    ) =>
      slot.dispatcher.dispatch(
        'writing.task1.grade',
        gradeInput,
        createRequestContext({
          requestId: `req_${environment}_${Math.random()}`,
          receivedAt: new Date(),
          deadlineMs: 60_000,
          organizationId: 'org_recovery_ramp',
          userId: 'student-1',
          identityMode: 'declared_id',
          environment,
          scopes: ['speaking.grade'],
        }),
      );

    try {
      // The first fresh process initializes missing state with zero tokens.
      await expect(task1(slotA, 'production')).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        diagnostic: 'ai_service:recovery_ramp_refused',
        retryable: true,
        localRefusal: true,
      });
      expect(receipts).toBe(0);

      // The second fresh process resets the lowest shared phase without adding
      // tokens; after the bucket refills it admits one dispatch and the next
      // dispatch is refused by the shared pool.
      // real-timer-ok: the shared bucket refills from Redis wall time.
      await sleep(150);
      await expect(task1(slotB, 'sandbox')).resolves.toMatchObject({
        operation: 'writing.task1.grade',
      });
      const refused = await task1(slotA, 'production').catch(
        (error: unknown) => error,
      );
      expect(refused).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        diagnostic: 'ai_service:recovery_ramp_refused',
        localRefusal: true,
      });
      expect(receipts).toBe(1);
      const notDispatched = [
        ...slotA.attempts.outcomes,
        ...slotB.attempts.outcomes,
      ].filter((entry) => entry.outcome === 'not_dispatched');
      expect(notDispatched).toHaveLength(2);

      // A successful admission in the phase plus the observation period lets
      // the next acquire advance one phase, then the following success and
      // observation period complete the ramp.
      // real-timer-ok: the observation period and token bucket use Redis wall time.
      await sleep(150);
      const phaseOne = await task1(slotA, 'production');
      expect(phaseOne).toMatchObject({ operation: 'writing.task1.grade' });
      await expect(gateB.readCoordinatorSnapshot()).resolves.toMatchObject([
        { downstream: 'ai-writing', active: true, phase: 1, admittedTotal: 2 },
      ]);
      // real-timer-ok: the observation period and token bucket use Redis wall time.
      await sleep(150);
      const secondPhase = await task1(slotB, 'sandbox');
      expect(secondPhase).toMatchObject({ operation: 'writing.task1.grade' });
      const steady = await Promise.all([
        task1(slotA, 'production'),
        task1(slotB, 'sandbox'),
        task1(slotA, 'sandbox'),
        task1(slotB, 'production'),
      ]);
      expect(steady).toHaveLength(4);
      const snapshot = await gateA.readCoordinatorSnapshot();
      expect(snapshot).toEqual([
        {
          downstream: 'ai-writing',
          active: false,
          phase: 2,
          admittedTotal: 2,
          ratePerSecond: 0,
          burst: 0,
        },
      ]);
      // Every gateway admission corresponds to one downstream receipt; the two
      // refusals never reached the controlled downstream.
      expect(receipts).toBe(7);
    } finally {
      slotA.breakers.onApplicationShutdown();
      slotB.breakers.onApplicationShutdown();
      gateA.onModuleDestroy();
      gateB.onModuleDestroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await slotA.client.close();
      await slotB.client.close();
    }
  });

  it('keeps overlapping cutover slots paced and rolls back through a fresh process without clearing open holds', async () => {
    const cutoverPhase = {
      ratePerSecond: 20,
      burst: 2,
      minObservationMs: 60,
    };
    const cutoverPhases = {
      'ai-writing': [cutoverPhase],
    } satisfies Record<string, readonly AiServiceRecoveryPhase[]>;
    const boundFor = (elapsedMs: number) =>
      cutoverPhase.burst + cutoverPhase.ratePerSecond * (elapsedMs / 1000);
    let healthy = false;
    let receipts = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        receipts += 1;
        if (!healthy) {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end('{}');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(task1Fixture));
      });
    });
    const origin = await listenOnLoopback(server);
    const createSlot = () => createRealSlot(origin, cutoverPhases);
    const dispatchTask1 = (
      slot: ReturnType<typeof createSlot>,
      requestId: string,
    ) => dispatchWritingTask1(slot, requestId, 'org_cutover');
    const dispatchUntilProviderFailures = async (
      slot: ReturnType<typeof createSlot>,
      prefix: string,
    ): Promise<number> => {
      let failures = 0;
      for (let attempt = 0; attempt < 1_000 && failures < 20; attempt += 1) {
        const before = receipts;
        const outcome = await dispatchTask1(slot, `${prefix}_${attempt}`).then(
          () => ({ kind: 'ok' as const }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        );
        const admittedByProvider = receipts > before;
        expect(outcome).toMatchObject(
          admittedByProvider
            ? {
                kind: 'error',
                error: {
                  code: 'AI_SERVICE_ERROR',
                  downstreamStatus: 503,
                },
              }
            : {
                kind: 'error',
                error: { diagnostic: 'ai_service:recovery_ramp_refused' },
              },
        );
        if (admittedByProvider) {
          failures += 1;
          continue;
        }
        // real-timer-ok: wait for the shared bucket to refill one token.
        await sleep(2);
      }
      return failures;
    };
    const oldSlot = createSlot();
    const newSlot = createSlot();
    const rollbackSlot = createSlot();

    try {
      const testStartedAt = await redisNowMs(redis);
      // The old slot's breaker opens while the provider keeps returning 5xx.
      const receiptsBeforeOldRun = receipts;
      const oldStartedAt = await redisNowMs(redis);
      expect(await dispatchUntilProviderFailures(oldSlot, 'old')).toBe(20);
      const oldFinishedAt = await redisNowMs(redis);
      expect(receipts - receiptsBeforeOldRun).toBeLessThanOrEqual(
        boundFor(oldFinishedAt - oldStartedAt),
      );
      const openTokensAfterOld = (
        (await redis.hget(WRITING_KEY, 'open_tokens')) ?? ''
      )
        .split(',')
        .filter(Boolean);
      expect(openTokensAfterOld).toHaveLength(1);
      const receiptsBeforeOldRefusal = receipts;
      const oldRefusal = await dispatchTask1(oldSlot, 'old_refused').catch(
        (error: unknown) => error,
      );
      expect(oldRefusal).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
      });
      expect(
        (oldRefusal as { diagnostic?: unknown }).diagnostic,
      ).toBeUndefined();
      expect(receipts).toBe(receiptsBeforeOldRefusal);

      // The cutover slot starts fresh while the provider still fails; its
      // breaker opens too and its open hold joins the old slot's hold.
      const receiptsBeforeNewRun = receipts;
      const newStartedAt = await redisNowMs(redis);
      expect(await dispatchUntilProviderFailures(newSlot, 'new')).toBe(20);
      const newFinishedAt = await redisNowMs(redis);
      expect(receipts - receiptsBeforeNewRun).toBeLessThanOrEqual(
        boundFor(newFinishedAt - newStartedAt),
      );
      const openTokensAfterBoth = (
        (await redis.hget(WRITING_KEY, 'open_tokens')) ?? ''
      )
        .split(',')
        .filter(Boolean);
      expect(openTokensAfterBoth).toHaveLength(2);
      expect(await redis.hget(WRITING_KEY, 'phase')).toBe('0');
      const receiptsBeforeOverlap = receipts;
      for (const slot of [oldSlot, newSlot]) {
        const refusal = await dispatchTask1(slot, 'overlap_refused').catch(
          (error: unknown) => error,
        );
        expect(refusal).toMatchObject({
          code: 'AI_SERVICE_UNAVAILABLE',
          retryable: true,
        });
        expect(
          (refusal as { diagnostic?: unknown }).diagnostic,
        ).toBeUndefined();
      }
      expect(receipts).toBe(receiptsBeforeOverlap);

      // The provider recovers and a rollback restarts the old slot as a fresh
      // process. It neither clears the other slots' holds nor adds tokens; it
      // is admitted at the lowest phase and a success plus the observation
      // period still cannot advance while the other holds remain open.
      healthy = true;
      const receiptsBeforeRollbackRun = receipts;
      const rollbackStartedAt = await redisNowMs(redis);
      let rollbackAdmitted = false;
      for (let attempt = 0; attempt < 200 && !rollbackAdmitted; attempt += 1) {
        const outcome = await dispatchTask1(
          rollbackSlot,
          `rollback_${attempt}`,
        ).then(
          () => ({ kind: 'ok' as const }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        );
        if (outcome.kind === 'ok') {
          rollbackAdmitted = true;
          break;
        }
        expect((outcome.error as { diagnostic?: unknown }).diagnostic).toBe(
          'ai_service:recovery_ramp_refused',
        );
        // real-timer-ok: wait for the shared bucket to refill one token.
        await sleep(2);
      }
      expect(rollbackAdmitted).toBe(true);
      const openTokensAfterRollback = (
        (await redis.hget(WRITING_KEY, 'open_tokens')) ?? ''
      )
        .split(',')
        .filter(Boolean);
      expect(openTokensAfterRollback).toHaveLength(2);
      // real-timer-ok: the observation period uses Redis wall time.
      await sleep(150);
      await expect(
        dispatchTask1(rollbackSlot, 'rollback_after_observation'),
      ).resolves.toMatchObject({ operation: 'writing.task1.grade' });
      const rollbackFinishedAt = await redisNowMs(redis);
      expect(receipts - receiptsBeforeRollbackRun).toBeLessThanOrEqual(
        boundFor(rollbackFinishedAt - rollbackStartedAt),
      );
      expect(await redis.hget(WRITING_KEY, 'phase')).toBe('0');
      const admittedTotal = Number(
        await redis.hget(WRITING_KEY, 'admitted_total'),
      );
      expect(admittedTotal).toBe(receipts);
      await expect(
        rollbackSlot.gate.readCoordinatorSnapshot(),
      ).resolves.toMatchObject([
        {
          downstream: 'ai-writing',
          active: true,
          phase: 0,
          admittedTotal,
        },
      ]);
      const testFinishedAt = await redisNowMs(redis);
      expect(receipts).toBeLessThanOrEqual(
        boundFor(testFinishedAt - testStartedAt),
      );
    } finally {
      oldSlot.breakers.onApplicationShutdown();
      newSlot.breakers.onApplicationShutdown();
      rollbackSlot.breakers.onApplicationShutdown();
      oldSlot.gate.onModuleDestroy();
      newSlot.gate.onModuleDestroy();
      rollbackSlot.gate.onModuleDestroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await oldSlot.client.close();
      await newSlot.client.close();
      await rollbackSlot.client.close();
    }
  });

  it('restarts a steady pool at the lowest phase on a fresh process first dispatch within the ramp bound', async () => {
    const steadyPhase = {
      ratePerSecond: 20,
      burst: 2,
      minObservationMs: 60,
    };
    const steadyPhases = {
      'ai-writing': [steadyPhase],
    } satisfies Record<string, readonly AiServiceRecoveryPhase[]>;
    const boundFor = (elapsedMs: number) =>
      steadyPhase.burst + steadyPhase.ratePerSecond * (elapsedMs / 1000);
    let receipts = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        receipts += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(task1Fixture));
      });
    });
    const origin = await listenOnLoopback(server);
    const createSlot = () => createRealSlot(origin, steadyPhases);
    const steadySlot = createSlot();
    const freshSlot = createSlot();
    const dispatchSteady = (
      slot: ReturnType<typeof createSlot>,
      requestId: string,
    ) => dispatchWritingTask1(slot, requestId, 'org_steady_fresh');
    try {
      // The first fresh process starts from zero tokens, then one success and
      // the observation period complete the single-phase ramp to steady.
      await expect(
        dispatchSteady(steadySlot, 'steady_refused'),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        diagnostic: 'ai_service:recovery_ramp_refused',
      });
      // real-timer-ok: the shared bucket refills from Redis wall time.
      await sleep(100);
      await expect(
        dispatchSteady(steadySlot, 'steady_recovery'),
      ).resolves.toMatchObject({ operation: 'writing.task1.grade' });
      // real-timer-ok: the observation period uses Redis wall time.
      await sleep(120);
      await expect(
        dispatchSteady(steadySlot, 'steady_complete'),
      ).resolves.toMatchObject({ operation: 'writing.task1.grade' });
      await expect(steadySlot.gate.readCoordinatorSnapshot()).resolves.toEqual([
        {
          downstream: 'ai-writing',
          active: false,
          phase: 1,
          admittedTotal: 1,
          ratePerSecond: 0,
          burst: 0,
        },
      ]);
      const generationBeforeFresh = Number(
        await redis.hget(WRITING_KEY, 'generation'),
      );

      // A fresh process's first dispatch restarts the lowest shared phase
      // without a breaker opening, and its burst stays within the bound.
      const receiptsBeforeFreshRun = receipts;
      const freshStartedAt = await redisNowMs(redis);
      await expect(
        dispatchSteady(freshSlot, 'fresh_first'),
      ).resolves.toMatchObject({ operation: 'writing.task1.grade' });
      expect(await redis.hget(WRITING_KEY, 'phase')).toBe('0');
      expect(Number(await redis.hget(WRITING_KEY, 'generation'))).toBe(
        generationBeforeFresh + 1,
      );
      await expect(freshSlot.gate.readCoordinatorSnapshot()).resolves.toEqual([
        {
          downstream: 'ai-writing',
          active: true,
          phase: 0,
          admittedTotal: 2,
          ratePerSecond: 20,
          burst: 2,
        },
      ]);
      const rapidErrors: unknown[] = [];
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await dispatchSteady(freshSlot, `fresh_rapid_${attempt}`).catch(
          (error: unknown) => {
            rapidErrors.push(error);
          },
        );
      }
      const freshFinishedAt = await redisNowMs(redis);
      expect(receipts - receiptsBeforeFreshRun).toBeLessThanOrEqual(
        boundFor(freshFinishedAt - freshStartedAt),
      );
      expect(rapidErrors.length).toBeGreaterThan(0);
      for (const error of rapidErrors) {
        expect(error).toMatchObject({
          diagnostic: 'ai_service:recovery_ramp_refused',
        });
      }
      expect(await redis.hget(WRITING_KEY, 'phase')).toBe('0');
    } finally {
      steadySlot.breakers.onApplicationShutdown();
      freshSlot.breakers.onApplicationShutdown();
      steadySlot.gate.onModuleDestroy();
      freshSlot.gate.onModuleDestroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await steadySlot.client.close();
      await freshSlot.client.close();
    }
  });

  it('defers a queued Speaking job on a real gate refusal, dispatches it once capacity returns, and expires it at its original deadline', async () => {
    const speakingPhases = {
      'ai-speaking': [{ ratePerSecond: 20, burst: 1, minObservationMs: 60 }],
    } satisfies Record<string, readonly AiServiceRecoveryPhase[]>;
    let receipts = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        receipts += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(speakingProviderResult));
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RedisAiServiceRecoveryGate(
      '',
      speakingPhases,
      gateClient(duplicateRedis()),
    );
    const limiterConfig = {
      ...GRADIENT2_DEFAULT_CONFIG,
      initialLimit: 20,
      minLimit: 20,
      maxLimit: 20,
    };
    const httpClient = new DownstreamHttpClient(
      { 'ai-speaking': origin },
      undefined,
      {},
      limiterConfig,
      undefined,
      gate,
    );
    const breakers = new DownstreamCircuitBreakers(() => 0, gate);
    const dispatcher = createHttpOperationDispatcher(
      httpClient,
      { mint: async () => 'internal-token' },
      [speakingV2QuestionGradingAdapter],
      fakeDispatchAttempts().recorder,
      fakeSandboxBudget(),
      undefined,
      () => 0,
      breakers,
    );
    const idempotency = new IdempotencyService(
      new InMemoryIdempotencyRepository(),
    );
    const clock = { now: new Date(speakingJob.createdAt) };
    const claims: Array<
      Parameters<SpeakingGradingJobRepositoryPort['claimNext']>[0]
    > = [];
    let returnToQueueCalls = 0;
    let dispatchMarks = 0;
    let succeeded = 0;
    const enqueued: Array<{ readonly delayMs?: number }> = [];
    const repository = {
      claimNext: async (
        input: Parameters<SpeakingGradingJobRepositoryPort['claimNext']>[0],
      ) => {
        claims.push(input);
        if (speakingJob.createdAt.getTime() < input.expireBefore.getTime()) {
          return {
            ...speakingJob,
            status: 'failed' as const,
            error: {
              code: 'JOB_EXPIRED',
              message: 'Speaking grading job expired',
              retryable: true,
            },
          };
        }
        return { ...speakingJob, status: 'running' as const };
      },
      returnToQueue: async () => {
        returnToQueueCalls += 1;
        return true;
      },
      markDispatchStarted: async () => {
        dispatchMarks += 1;
        return true;
      },
      findOwned: async () => ({ ...speakingJob, status: 'running' as const }),
      succeed: async () => {
        succeeded += 1;
        return true;
      },
      recordLateMeteringEvidence: async () => true,
      releaseQuotaReservation: async () => true,
      settleQuotaReservation: async (input: { settle(): Promise<unknown> }) => {
        await input.settle();
      },
      fail: async () => true,
    };
    const queue = {
      enqueue: async (input: { readonly delayMs?: number }) => {
        enqueued.push(input);
      },
    };
    const recordExpired = jest.fn();
    const sandboxRelease = jest.fn(async () => undefined);
    const finalize = jest.fn(async () => 'landed' as const);
    const worker = new ProcessSpeakingGradingJob({
      repository,
      queue,
      audioRepository: {
        findUpload: async () => ({
          kind: 'asset' as const,
          asset: speakingAsset,
        }),
      },
      audioStorage: { readObject: async () => speakingAudio },
      concurrencyLimiter: {
        acquire: async () => ({
          allowed: true as const,
          lease: { release: async () => undefined },
        }),
      },
      orchestrator: new GradingOrchestrator(dispatcher, idempotency),
      finalizer: {
        finalize,
        recordUndeliveredResponse: async () => undefined,
      },
      meteringTelemetry: { recordWorkerDispatch: jest.fn() },
      recordOutcome: jest.fn(),
      recordMetrics: {
        recordQueueWait: jest.fn(),
        recordDuration: jest.fn(),
        recordExpired,
        recordPermitRefusal: jest.fn(),
      },
      sandboxBudget: { release: sandboxRelease },
      operationSuspension: { isSuspended: async () => false },
      recordSuspensionRefusal: jest.fn(),
      now: () => new Date(clock.now.getTime()),
    });

    try {
      // The worker builds request deadlines from the job's logical clock, so
      // the dispatcher's deadline check reads the same clock.
      jest.spyOn(Date, 'now').mockImplementation(() => clock.now.getTime());
      // The shared bucket starts empty, so the real gate refuses the dispatch
      // before the dispatch mark and the job returns to the queue delayed.
      await worker.execute({ environment: speakingJob.environment });
      expect(claims[0]?.expireBefore).toEqual(
        new Date(
          clock.now.getTime() - SPEAKING_GRADING_JOB_POLICY.queueExpiryMs,
        ),
      );
      expect(receipts).toBe(0);
      expect(dispatchMarks).toBe(0);
      expect(returnToQueueCalls).toBe(1);
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]?.delayMs).toBe(
        SPEAKING_GRADING_JOB_POLICY.permitRetryDelayMs,
      );
      expect(finalize).not.toHaveBeenCalled();
      await expect(gate.readCoordinatorSnapshot()).resolves.toMatchObject([
        { downstream: 'ai-speaking', active: true, phase: 0, admittedTotal: 0 },
      ]);

      // Once the bucket refills, the same job is dispatched exactly once.
      // real-timer-ok: the shared bucket refills from Redis wall time.
      await sleep(150);
      await worker.execute({ environment: speakingJob.environment });
      expect(receipts).toBe(1);
      expect(dispatchMarks).toBe(1);
      expect(succeeded).toBe(1);
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(returnToQueueCalls).toBe(1);
      expect(enqueued).toHaveLength(1);
      await expect(gate.readCoordinatorSnapshot()).resolves.toMatchObject([
        { downstream: 'ai-speaking', active: true, phase: 0, admittedTotal: 1 },
      ]);

      // A job whose capacity never returns is refused again, and once its
      // original queue deadline passes the claim reports it expired instead
      // of dispatching or returning it to the queue again.
      await redis.flushdb();
      await worker.execute({ environment: speakingJob.environment });
      expect(receipts).toBe(1);
      expect(dispatchMarks).toBe(1);
      expect(returnToQueueCalls).toBe(2);
      expect(enqueued).toHaveLength(2);
      clock.now = new Date(
        speakingJob.createdAt.getTime() +
          SPEAKING_GRADING_JOB_POLICY.queueExpiryMs +
          1,
      );
      await worker.execute({ environment: speakingJob.environment });
      expect(claims).toHaveLength(4);
      expect(claims[3]?.expireBefore).toEqual(
        new Date(
          clock.now.getTime() - SPEAKING_GRADING_JOB_POLICY.queueExpiryMs,
        ),
      );
      expect(receipts).toBe(1);
      expect(dispatchMarks).toBe(1);
      expect(returnToQueueCalls).toBe(2);
      expect(enqueued).toHaveLength(2);
      expect(recordExpired).toHaveBeenCalledTimes(1);
      expect(sandboxRelease).toHaveBeenCalledWith(
        speakingJob.organizationId,
        speakingJob.jobId,
      );
    } finally {
      jest.restoreAllMocks();
      breakers.onApplicationShutdown();
      gate.onModuleDestroy();
      await httpClient.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
