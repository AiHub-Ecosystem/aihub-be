import { createServer } from 'node:http';

import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { AiServiceRecoveryPhase } from '@/config/ai-service-recovery-ramp';
import type { GradeTask2Request } from '@/contracts/writing/grading';
import type { DownstreamId } from '@/downstream/downstream.types';
import { speakingV2ResponseGetAdapter } from '@/downstream/speaking/speaking-v2.adapters';
import { task1GradeAdapter } from '@/downstream/writing/task1-grade.adapter';
import { task2GradeAdapter } from '@/downstream/writing/task2-grade.adapter';
import type {
  AiServiceRecoveryCoordinatorSnapshot,
  AiServiceRecoveryGateAcquireDecision,
  AiServiceRecoveryGateOutcome,
  AiServiceRecoveryGatePermit,
  AiServiceRecoveryGatePort,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import { isDefinitelyNotDispatched } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http-errors';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { GRADIENT2_DEFAULT_CONFIG } from '@/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter';
import { createIdempotencyFingerprint } from '@/modules/idempotency/application/idempotency-fingerprint';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { GetSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/get-speaking-grading-job';

import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';
import {
  breakerState,
  closeLoopbackServer,
  deferred,
  listenOnLoopback,
} from '../../../../../../test/support/gateway/downstream-circuit-breakers.spec-support';
import { metricValue } from '../../../../../../test/support/gateway/fault-timing';
import { registerHttpOperationDispatcherHooks } from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  fakeDispatchAttempts,
  fakeDownstreamRetryBudget,
  fakeSandboxBudget,
  gradeInput,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import {
  type ProductionOperationDispatcher,
  createHttpOperationDispatcher,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';
import { job as speakingJob } from '../../../../../../test/support/speaking/process-speaking-grading-job.spec-support';
import {
  recordBreakerRecoveryAdmission,
  setBreakerRecoveryCoordinatorSource,
} from './breaker-recovery-metrics';
import { RECOVERY_OPEN_TOKEN_TTL_MS } from './redis-ai-service-recovery-gate';

const task1Fixture = fixtureJson('ai-writing', 'grade-task1.response.json');
const task2Fixture = fixtureJson('ai-writing', 'grade-task2.response.json');
const task2Input: GradeTask2Request = {
  question: 'Some people think schools should teach coding. Discuss.',
  topic: 'education',
  essay: 'A short essay.',
};
// A stored-result read must name the response it was asked for (#2173).
const SPEAKING_RESPONSE_ID = 'response-1';
const speakingResult = (() => {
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
    !('meta' in body.data) ||
    typeof body.data.meta !== 'object' ||
    body.data.meta === null ||
    typeof priorities !== 'object' ||
    priorities === null ||
    !('question_result' in priorities)
  ) {
    throw new Error('Speaking fixtures must contain data and error priorities');
  }
  return {
    ...body,
    data: {
      ...body.data,
      meta: { ...body.data.meta, response_id: SPEAKING_RESPONSE_ID },
      error_priority: priorities.question_result,
    },
  };
})();
const writingPhases: readonly AiServiceRecoveryPhase[] = [
  { ratePerSecond: 1_000, burst: 2, minObservationMs: 30_000 },
  { ratePerSecond: 1_000, burst: 3, minObservationMs: 30_000 },
];

interface PoolState {
  generation: number;
  phase: number;
  phaseStartedMs: number;
  phaseSuccess: boolean;
  openTokens: Map<string, number>;
  tokens: number;
  tokensUpdatedMs: number;
  admittedTotal: number;
}

class SharedRecoveryState {
  readonly pools = new Map<AiServiceRecoveryPool, PoolState>();

  constructor(
    readonly phases: Readonly<
      Partial<Record<AiServiceRecoveryPool, readonly AiServiceRecoveryPhase[]>>
    >,
    readonly now: () => number = () => Date.now(),
  ) {}
}

type AiServiceRecoveryPool = 'ai-writing' | 'ai-speaking';

// Mirrors the Redis coordinator state machine so the transport path can be
// exercised without a Redis server; the DB lane runs the real Lua scripts.
class InMemoryRecoveryGate implements AiServiceRecoveryGatePort {
  private readonly fresh = new Set<AiServiceRecoveryPool>();
  readonly acquires: Array<{ readonly pool: AiServiceRecoveryPool }> = [];
  readonly outcomes: Array<{
    readonly permit: AiServiceRecoveryGatePermit;
    readonly outcome: AiServiceRecoveryGateOutcome;
  }> = [];
  readonly opened: string[] = [];
  readonly closed: string[] = [];

  constructor(private readonly state: SharedRecoveryState) {}

  isEnabled(pool: DownstreamId): boolean {
    return (
      (pool === 'ai-writing' || pool === 'ai-speaking') &&
      this.state.phases[pool] !== undefined
    );
  }

  async acquire(
    pool: AiServiceRecoveryPool,
  ): Promise<AiServiceRecoveryGateAcquireDecision> {
    this.acquires.push({ pool });
    const phases = this.state.phases[pool];
    if (phases === undefined) {
      return {
        allowed: true,
        permit: { pool, generation: 0, phase: 0, recovery: false },
      };
    }
    const now = this.state.now();
    let entry = this.state.pools.get(pool);
    const first = !this.fresh.has(pool);
    if (first) this.fresh.add(pool);
    if (entry === undefined) {
      entry = {
        generation: 1,
        phase: 0,
        phaseStartedMs: now,
        phaseSuccess: false,
        openTokens: new Map(),
        tokens: 0,
        tokensUpdatedMs: now,
        admittedTotal: 0,
      };
      this.state.pools.set(pool, entry);
    } else if (first) {
      // A fresh process never adds tokens and never clears another slot's
      // open-breaker holds; it refills the existing bucket at the lowest rate.
      const lowest = phases[0];
      if (lowest !== undefined) {
        const elapsed = Math.max(0, now - entry.tokensUpdatedMs);
        entry.tokens = Math.min(
          lowest.burst,
          entry.tokens + (elapsed * lowest.ratePerSecond) / 1_000,
        );
      }
      entry.tokensUpdatedMs = now;
      entry.generation += 1;
      entry.phase = 0;
      entry.phaseStartedMs = now;
      entry.phaseSuccess = false;
    }
    const current = entry;
    for (const [token, expiry] of current.openTokens) {
      if (expiry <= now) current.openTokens.delete(token);
    }
    if (
      current.phase < phases.length &&
      current.phaseSuccess &&
      current.openTokens.size === 0 &&
      now - current.phaseStartedMs >=
        (phases[current.phase]?.minObservationMs ?? 0)
    ) {
      const oldPhase = phases[current.phase];
      if (oldPhase !== undefined) {
        const elapsed = Math.max(0, now - current.tokensUpdatedMs);
        current.tokens = Math.min(
          oldPhase.burst,
          current.tokens + (elapsed * oldPhase.ratePerSecond) / 1_000,
        );
      }
      current.phase += 1;
      current.phaseStartedMs = now;
      current.phaseSuccess = false;
      if (current.phase < phases.length) {
        const nextBurst = phases[current.phase]?.burst ?? 0;
        if (current.tokens > nextBurst) current.tokens = nextBurst;
      }
      current.tokensUpdatedMs = now;
    }
    if (current.phase >= phases.length) {
      return {
        allowed: true,
        permit: {
          pool,
          generation: current.generation,
          phase: current.phase,
          recovery: false,
        },
      };
    }
    const phase = phases[current.phase];
    if (phase === undefined) {
      throw new Error('configured recovery phase is missing');
    }
    const elapsed = Math.max(0, now - current.tokensUpdatedMs);
    current.tokens = Math.min(
      phase.burst,
      current.tokens + (elapsed * phase.ratePerSecond) / 1_000,
    );
    current.tokensUpdatedMs = now;
    if (current.tokens < 1) {
      const retryAfterMs = Math.max(
        1,
        Math.ceil(((1 - current.tokens) * 1_000) / phase.ratePerSecond),
      );
      return { allowed: false, retryAfterMs };
    }
    current.tokens -= 1;
    current.admittedTotal += 1;
    recordBreakerRecoveryAdmission(pool);
    return {
      allowed: true,
      permit: {
        pool,
        generation: current.generation,
        phase: current.phase,
        recovery: true,
      },
    };
  }

  async reportOutcome(
    permit: AiServiceRecoveryGatePermit,
    outcome: AiServiceRecoveryGateOutcome,
  ): Promise<void> {
    this.outcomes.push({ permit, outcome });
    if (!permit.recovery) return;
    const phases = this.state.phases[permit.pool];
    const entry = this.state.pools.get(permit.pool);
    if (phases === undefined || entry === undefined) return;
    if (permit.generation !== entry.generation) return;
    if (outcome === 'success') {
      if (entry.phase >= phases.length || permit.phase !== entry.phase) return;
      entry.phaseSuccess = true;
      return;
    }
    if (entry.phase >= phases.length) return;
    const now = this.state.now();
    entry.generation += 1;
    entry.phase = 0;
    entry.phaseStartedMs = now;
    entry.phaseSuccess = false;
    entry.tokens = 0;
    entry.tokensUpdatedMs = now;
  }

  async noteBreakerOpened(
    pool: AiServiceRecoveryPool,
    token: string,
  ): Promise<void> {
    if (!this.isEnabled(pool)) return;
    this.opened.push(pool);
    const phases = this.state.phases[pool];
    if (phases === undefined) return;
    const now = this.state.now();
    let entry = this.state.pools.get(pool);
    if (entry === undefined) {
      entry = {
        generation: 1,
        phase: 0,
        phaseStartedMs: now,
        phaseSuccess: false,
        openTokens: new Map(),
        tokens: 0,
        tokensUpdatedMs: now,
        admittedTotal: 0,
      };
      this.state.pools.set(pool, entry);
    }
    for (const [held, expiry] of entry.openTokens) {
      if (expiry <= now) entry.openTokens.delete(held);
    }
    entry.openTokens.set(token, now + RECOVERY_OPEN_TOKEN_TTL_MS);
    entry.generation += 1;
    entry.phase = 0;
    entry.phaseStartedMs = now;
    entry.phaseSuccess = false;
    entry.tokens = 0;
    entry.tokensUpdatedMs = now;
  }

  async noteBreakerClosed(
    pool: AiServiceRecoveryPool,
    token: string,
  ): Promise<void> {
    if (!this.isEnabled(pool)) return;
    this.closed.push(pool);
    const entry = this.state.pools.get(pool);
    if (entry === undefined) return;
    if (!entry.openTokens.delete(token)) return;
    if (entry.openTokens.size === 0) entry.phaseStartedMs = this.state.now();
  }

  async readCoordinatorSnapshot(): Promise<
    readonly AiServiceRecoveryCoordinatorSnapshot[]
  > {
    const snapshots: AiServiceRecoveryCoordinatorSnapshot[] = [];
    for (const pool of ['ai-writing', 'ai-speaking'] as const) {
      const phases = this.state.phases[pool];
      if (phases === undefined) continue;
      const entry = this.state.pools.get(pool);
      const phase = entry?.phase ?? 0;
      const activePhase = phase < phases.length ? phases[phase] : undefined;
      snapshots.push({
        downstream: pool,
        active: activePhase !== undefined,
        phase,
        admittedTotal: entry?.admittedTotal ?? 0,
        ratePerSecond: activePhase?.ratePerSecond ?? 0,
        burst: activePhase?.burst ?? 0,
      });
    }
    return snapshots;
  }

  admittedTotal(pool: AiServiceRecoveryPool): number {
    return this.state.pools.get(pool)?.admittedTotal ?? 0;
  }

  phaseOf(pool: AiServiceRecoveryPool): number | undefined {
    return this.state.pools.get(pool)?.phase;
  }
}

function requestContext(
  requestId: string,
  environment: 'production' | 'sandbox',
  deadlineMs = 60_000,
) {
  return createRequestContext({
    requestId,
    receivedAt: new Date(),
    deadlineMs,
    organizationId: 'org_recovery_ramp',
    userId: 'student-1',
    identityMode: 'declared_id',
    environment,
    scopes: ['speaking.grade'],
  });
}

interface Slot {
  readonly gate: InMemoryRecoveryGate;
  readonly dispatcher: ProductionOperationDispatcher;
  readonly attempts: ReturnType<typeof fakeDispatchAttempts>;
  readonly client: DownstreamHttpClient;
  readonly breakers: DownstreamCircuitBreakers;
}

function createSlot(
  origin: string,
  state: SharedRecoveryState,
  adapters: Parameters<typeof createHttpOperationDispatcher>[2],
  retryBudget?: ReturnType<typeof fakeDownstreamRetryBudget>['port'],
): Slot {
  const gate = new InMemoryRecoveryGate(state);
  const client = new DownstreamHttpClient(
    origin,
    undefined,
    {},
    GRADIENT2_DEFAULT_CONFIG,
    undefined,
    gate,
  );
  const breakers = new DownstreamCircuitBreakers(() => 0, gate);
  const attempts = fakeDispatchAttempts();
  const dispatcher = createHttpOperationDispatcher(
    client,
    { mint: async () => 'internal-token' },
    adapters,
    attempts.recorder,
    fakeSandboxBudget(),
    retryBudget,
    () => 0,
    breakers,
  );
  return { gate, dispatcher, attempts, client, breakers };
}

describe('Shared AI Service recovery ramp through the real transport path', () => {
  registerHttpOperationDispatcherHooks();

  it('caps both tiers and overlapping slots by phase, advances only on time and success, resets on provider failure, and resumes steady admission', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const state = new SharedRecoveryState({ 'ai-writing': writingPhases });
    let slotA: Slot | undefined;
    let slotB: Slot | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    try {
      let task1Receipts = 0;
      let task2Receipts = 0;
      let failNextTask1 = false;
      const probeStarted = deferred();
      const probeReply = deferred();
      server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          if (request.url === '/v1/grading-feedback-task2') {
            task2Receipts += 1;
            if (task2Receipts <= 20) {
              response.writeHead(503, { 'content-type': 'application/json' });
              response.end('{}');
              return;
            }
            probeStarted.resolve();
            void probeReply.promise.then(() => {
              response.writeHead(200, { 'content-type': 'application/json' });
              return response.end(JSON.stringify(task2Fixture));
            });
            return;
          }
          task1Receipts += 1;
          if (failNextTask1) {
            failNextTask1 = false;
            response.writeHead(503, { 'content-type': 'application/json' });
            response.end('{}');
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(task1Fixture));
        });
      });
      const origin = await listenOnLoopback(server);
      slotA = createSlot(origin, state, [task1GradeAdapter, task2GradeAdapter]);
      slotB = createSlot(origin, state, [task1GradeAdapter, task2GradeAdapter]);
      const a = slotA;
      const b = slotB;
      const task1 = (slot: Slot, environment: 'production' | 'sandbox') =>
        slot.dispatcher.dispatch(
          'writing.task1.grade',
          gradeInput,
          requestContext(
            `req_task1_${environment}_${Math.random()}`,
            environment,
          ),
        );
      const task2 = (slot: Slot, environment: 'production' | 'sandbox') =>
        slot.dispatcher.dispatch(
          'writing.task2.grade',
          task2Input,
          requestContext(
            `req_task2_${environment}_${Math.random()}`,
            environment,
          ),
        );

      // A fresh process with no shared state starts at the lowest phase with
      // zero tokens, so its first dispatch is refused until a token refills.
      await expect(task1(a, 'production')).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        diagnostic: 'ai_service:recovery_ramp_refused',
        retryable: true,
      });
      expect(task1Receipts).toBe(0);
      // A second fresh process restarts the lowest shared phase but never adds
      // tokens, so it is refused at the same instant.
      await expect(task1(b, 'sandbox')).rejects.toMatchObject({
        diagnostic: 'ai_service:recovery_ramp_refused',
      });
      expect(task1Receipts).toBe(0);
      expect(a.gate.phaseOf('ai-writing')).toBe(0);
      await jest.advanceTimersByTimeAsync(1);
      await expect(task1(b, 'sandbox')).resolves.toMatchObject({
        operation: 'writing.task1.grade',
      });
      expect(task1Receipts).toBe(1);

      let providerFailures = 0;
      for (
        let attempt = 0;
        attempt < 21 && providerFailures < 20;
        attempt += 1
      ) {
        await jest.advanceTimersByTimeAsync(1);
        const outcome = await task2(a, 'production').catch(
          (error: unknown) => error,
        );
        if (outcome instanceof AppError && outcome.downstreamStatus === 503) {
          providerFailures += 1;
        }
      }
      expect(providerFailures).toBe(20);
      expect(task2Receipts).toBe(20);
      expect(await breakerState('writing.task2.grade')).toBe('1');
      expect(a.gate.opened).toEqual(['ai-writing']);

      // The half-open probe spends one permit from the lowest shared phase.
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await breakerState('writing.task2.grade')).toBe('2');
      const admittedBeforeProbe = a.gate.admittedTotal('ai-writing');
      const probe = task2(a, 'production');
      void probe.catch(() => undefined);
      await probeStarted.promise;
      expect(a.gate.admittedTotal('ai-writing')).toBe(admittedBeforeProbe + 1);
      expect(task2Receipts).toBe(21);

      // While the probe is pending, the breaker refuses another task2 call
      // without touching the gate, and a new-traffic plus retry surge across
      // both slots and tiers gets only the remaining burst token.
      const breakerRefusal = await task2(a, 'production').catch(
        (error: unknown) => error,
      );
      expect(breakerRefusal).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        retryable: true,
      });
      expect(task2Receipts).toBe(21);
      const admitsBeforeSurge = a.gate.admittedTotal('ai-writing');
      const notDispatchedBefore = [
        ...a.attempts.outcomes,
        ...b.attempts.outcomes,
      ].filter((entry) => entry.outcome === 'not_dispatched').length;
      const surge = await Promise.allSettled([
        task1(a, 'production'),
        task1(b, 'sandbox'),
        task1(a, 'production'),
        task1(b, 'sandbox'),
      ]);
      const admittedSurge = surge.filter(
        (result) => result.status === 'fulfilled',
      );
      const refusedSurge = surge.filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      expect(admittedSurge).toHaveLength(1);
      expect(refusedSurge).toHaveLength(3);
      for (const refused of refusedSurge) {
        expect(refused.reason).toBeInstanceOf(AppError);
        expect(refused.reason).toMatchObject({
          code: 'AI_SERVICE_UNAVAILABLE',
          retryable: true,
          retryAfterMs: 1,
          localRefusal: true,
          diagnostic: 'ai_service:recovery_ramp_refused',
        });
        expect(isDefinitelyNotDispatched(refused.reason)).toBe(true);
      }
      expect(a.gate.admittedTotal('ai-writing')).toBe(admitsBeforeSurge + 1);
      expect(task1Receipts).toBe(2);
      const surgeRefusals = [
        ...a.attempts.outcomes,
        ...b.attempts.outcomes,
      ].filter((entry) => entry.outcome === 'not_dispatched');
      expect(surgeRefusals).toHaveLength(notDispatchedBefore + 3);

      // The probe success closes the breaker and records the phase success.
      probeReply.resolve();
      await expect(probe).resolves.toMatchObject({
        operation: 'writing.task2.grade',
      });
      expect(await breakerState('writing.task2.grade')).toBe('0');
      expect(a.gate.closed).toEqual(['ai-writing']);
      expect(a.gate.phaseOf('ai-writing')).toBe(0);
      expect(a.gate.outcomes.at(-1)?.outcome).toBe('success');

      // Closing the last breaker hold restarts the phase clock: the next
      // acquire neither advances yet nor has a token left after the surge.
      await expect(task1(a, 'production')).rejects.toMatchObject({
        diagnostic: 'ai_service:recovery_ramp_refused',
        retryAfterMs: 1,
      });
      expect(a.gate.phaseOf('ai-writing')).toBe(0);
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(task1(a, 'production')).resolves.toMatchObject({
        operation: 'writing.task1.grade',
      });
      expect(a.gate.phaseOf('ai-writing')).toBe(1);

      // A provider failure during recovery resets the pool to the lowest
      // phase with no banked tokens.
      await jest.advanceTimersByTimeAsync(1);
      failNextTask1 = true;
      const recoveryCounterBefore = await metricValue(
        'aihub_breaker_recovery_admitted_total',
        { downstream: 'ai-writing' },
      );
      await expect(task1(a, 'production')).rejects.toMatchObject({
        code: 'AI_SERVICE_ERROR',
        downstreamStatus: 503,
      });
      expect(
        await metricValue('aihub_breaker_recovery_admitted_total', {
          downstream: 'ai-writing',
        }),
      ).toBe(recoveryCounterBefore + 1);
      expect(a.gate.phaseOf('ai-writing')).toBe(0);
      await expect(task1(a, 'production')).rejects.toMatchObject({
        diagnostic: 'ai_service:recovery_ramp_refused',
        retryAfterMs: 1,
      });

      // Time alone does not advance without a success from this phase.
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(task1(a, 'production')).resolves.toMatchObject({
        operation: 'writing.task1.grade',
      });
      expect(a.gate.phaseOf('ai-writing')).toBe(0);
      await expect(task1(a, 'production')).resolves.toMatchObject({
        operation: 'writing.task1.grade',
      });
      expect(a.gate.phaseOf('ai-writing')).toBe(1);

      // During recovery, gateway admissions match downstream HTTP receipts for
      // this pool: no path reaches the controlled downstream uncoordinated.
      expect(task1Receipts + task2Receipts).toBe(
        a.gate.admittedTotal('ai-writing'),
      );

      // One more successful phase completes the ramp and returns steady
      // admission, where permits are counted without a shared token cap.
      await jest.advanceTimersByTimeAsync(30_000);
      const steadyAdmitsBefore = a.gate.admittedTotal('ai-writing');
      const steady = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          task1(a, index % 2 === 0 ? 'production' : 'sandbox'),
        ),
      );
      expect(steady).toHaveLength(5);
      // Steady admissions are ordinary traffic: they do not count as recovery
      // admissions in the coordinator total or the process counter.
      expect(a.gate.admittedTotal('ai-writing')).toBe(steadyAdmitsBefore);
      const snapshot = await a.gate.readCoordinatorSnapshot();
      expect(snapshot).toEqual([
        {
          downstream: 'ai-writing',
          active: false,
          phase: 2,
          admittedTotal: a.gate.admittedTotal('ai-writing'),
          ratePerSecond: 0,
          burst: 0,
        },
      ]);
      // Steady admissions still reach the controlled downstream one-for-one
      // even though they are outside the recovery admission counter.
      const totalAdmitted = a.gate.admittedTotal('ai-writing');
      expect(totalAdmitted).toBeGreaterThan(0);
      expect(task1Receipts + task2Receipts).toBe(totalAdmitted + 5);

      const counterBefore = await metricValue(
        'aihub_breaker_recovery_admitted_total',
        { downstream: 'ai-writing' },
      );
      await expect(task1(a, 'production')).resolves.toMatchObject({
        operation: 'writing.task1.grade',
      });
      expect(
        await metricValue('aihub_breaker_recovery_admitted_total', {
          downstream: 'ai-writing',
        }),
      ).toBe(counterBefore);
      expect(task1Receipts + task2Receipts).toBe(totalAdmitted + 6);

      setBreakerRecoveryCoordinatorSource(async () =>
        a.gate.readCoordinatorSnapshot(),
      );
      const metrics = await getMetrics();
      expect(metrics).toContain(
        'aihub_breaker_recovery_coordinator_admitted_total{downstream="ai-writing"}',
      );
      expect(metrics).toContain(
        'aihub_breaker_recovery_active{downstream="ai-writing"} 0',
      );
      expect(metrics).toContain(
        'aihub_breaker_recovery_phase_rate_per_second{downstream="ai-writing"} 0',
      );
    } finally {
      setBreakerRecoveryCoordinatorSource(undefined);
      jest.useRealTimers();
      slotA?.breakers.onApplicationShutdown();
      slotB?.breakers.onApplicationShutdown();
      await closeLoopbackServer(server);
      await slotA?.client.close();
      await slotB?.client.close();
    }
  });

  it('spends one permit per retry and GET read, refuses without hammering the gate, and spends none on local polling or completed replays', async () => {
    const clock = { now: 1_000_000 };
    const state = new SharedRecoveryState(
      {
        'ai-writing': [
          { ratePerSecond: 1, burst: 1, minObservationMs: 30_000 },
        ],
        'ai-speaking': [
          { ratePerSecond: 1, burst: 1, minObservationMs: 1_000 },
        ],
      },
      () => clock.now,
    );
    let slot: Slot | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    try {
      let task1Receipts = 0;
      let getReceipts = 0;
      server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          if (request.method === 'GET') {
            getReceipts += 1;
            if (getReceipts === 2) {
              response.writeHead(500, { 'content-type': 'application/json' });
              response.end('{}');
              return;
            }
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(speakingResult));
            return;
          }
          task1Receipts += 1;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(task1Fixture));
        });
      });
      const origin = await listenOnLoopback(server);
      const retryBudget = fakeDownstreamRetryBudget('admitted');
      slot = createSlot(
        origin,
        state,
        [task1GradeAdapter, speakingV2ResponseGetAdapter],
        retryBudget.port,
      );
      const activeSlot = slot;

      // Missing shared state starts at the lowest phase with zero tokens, so
      // the first dispatch is refused until the bucket refills.
      await expect(
        activeSlot.dispatcher.dispatch(
          'writing.task1.grade',
          gradeInput,
          requestContext('req_first_attempt', 'production'),
        ),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        diagnostic: 'ai_service:recovery_ramp_refused',
        retryAfterMs: 1_000,
      });
      clock.now += 1_000;
      await expect(
        activeSlot.dispatcher.dispatch(
          'writing.task1.grade',
          gradeInput,
          requestContext('req_first_admitted', 'production'),
        ),
      ).resolves.toMatchObject({ operation: 'writing.task1.grade' });
      expect(task1Receipts).toBe(1);
      expect(activeSlot.gate.admittedTotal('ai-writing')).toBe(1);

      // A local recovery refusal is not retried by the AIHUB policy: the
      // gate is asked once and no second downstream request is made.
      const acquiresBeforeRefusal = activeSlot.gate.acquires.length;
      const refused = await activeSlot.dispatcher
        .dispatch(
          'writing.task1.grade',
          gradeInput,
          requestContext('req_refused', 'production'),
        )
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(AppError);
      expect(refused).toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        httpStatus: 503,
        retryable: true,
        retryAfterMs: 1_000,
        localRefusal: true,
        diagnostic: 'ai_service:recovery_ramp_refused',
      });
      expect(isDefinitelyNotDispatched(refused)).toBe(true);
      expect(activeSlot.gate.acquires.length).toBe(acquiresBeforeRefusal + 1);
      expect(retryBudget.reserveRetry).not.toHaveBeenCalled();
      expect(task1Receipts).toBe(1);
      expect(activeSlot.attempts.outcomes.at(-1)?.outcome).toBe(
        'not_dispatched',
      );

      // First attempt and a provider GET result read each spend one permit.
      // The GET result read that the provider fails once is retried by the
      // AIHUB policy; both attempts spend a permit.
      const getResult = () =>
        activeSlot.dispatcher.dispatch(
          'speaking.v2.response-get',
          { response_id: SPEAKING_RESPONSE_ID },
          requestContext('req_get', 'production'),
        );
      await expect(getResult()).rejects.toMatchObject({
        diagnostic: 'ai_service:recovery_ramp_refused',
        retryAfterMs: 1_000,
      });
      clock.now += 1_000;
      await expect(getResult()).resolves.toMatchObject({
        operation: 'speaking.v2.response-get',
      });
      expect(getReceipts).toBe(1);
      expect(activeSlot.gate.admittedTotal('ai-speaking')).toBe(1);
      clock.now += 1_000;
      const acquiresBeforeGet = activeSlot.gate.acquires.length;
      const recoveryAdmittedBeforeGet =
        activeSlot.gate.admittedTotal('ai-speaking');
      await expect(getResult()).resolves.toMatchObject({
        operation: 'speaking.v2.response-get',
      });
      expect(getReceipts).toBe(3);
      // The first attempt and its AIHUB retry each asked the gate for a permit.
      expect(activeSlot.gate.acquires.length).toBe(acquiresBeforeGet + 2);
      // The single phase had already completed, so these were steady
      // admissions and are not part of the recovery admission counter.
      expect(activeSlot.gate.admittedTotal('ai-speaking')).toBe(
        recoveryAdmittedBeforeGet,
      );
      expect(retryBudget.reserveRetry).toHaveBeenCalledTimes(1);

      // Local polling reads the stored job without acquiring a permit.
      const acquiresBeforeLocalReads = activeSlot.gate.acquires.length;
      const polling = new GetSpeakingGradingJob({
        findOwned: async () => ({ ...speakingJob, status: 'succeeded' }),
      });
      await expect(
        polling.execute({
          owner: {
            organizationId: speakingJob.organizationId,
            endUserId: speakingJob.endUserId,
            environment: speakingJob.environment,
          },
          jobId: speakingJob.jobId,
        }),
      ).resolves.toMatchObject({ status: 'succeeded' });
      expect(activeSlot.gate.acquires.length).toBe(acquiresBeforeLocalReads);

      // A confirmed completed Writing replay returns the stored result and
      // never runs the dispatch work or spends capacity.
      const repository = new InMemoryIdempotencyRepository(() => clock.now);
      const idempotency = new IdempotencyService(repository, () => clock.now);
      const organizationId = 'org_replay';
      const operation = 'writing.task1.grade' as const;
      const requestBody = {
        question: 'Describe the chart.',
        chart_type: 'Bar Chart',
        essay: 'A clear essay.',
        image_url: 'https://example.com/chart.png',
      };
      const fingerprintHex = createIdempotencyFingerprint({
        organizationId,
        operation,
        environment: 'production',
        actorId: 'student_replay',
        requestBody,
      });
      const storedRequestId = 'req_stored';
      await repository.reserve({
        organizationId,
        operation,
        actorScope: '',
        idempotencyKey: 'replay-key',
        fingerprintHex,
        requestId: storedRequestId,
        expiresAt: new Date(clock.now + 60_000),
      });
      await repository.complete({
        organizationId,
        operation,
        actorScope: '',
        idempotencyKey: 'replay-key',
        requestId: storedRequestId,
        responseStatus: 200,
        responseBody: { data: { marker: 'stored-result' } },
      });
      const work = jest.fn(async () => ({ marker: 'fresh-result' }));
      await expect(
        idempotency.execute(
          {
            organizationId,
            operation,
            environment: 'production',
            idempotencyKey: 'replay-key',
            actorId: 'student_replay',
            requestBody,
            requestId: 'req_replay',
            timeoutMs: 5_000,
            signal: AbortSignal.timeout(5_000),
            deadlineAt: new Date(clock.now + 5_000),
          },
          work,
          (value) => value,
        ),
      ).resolves.toMatchObject({
        replay: true,
        result: { data: { marker: 'stored-result' } },
      });
      expect(work).not.toHaveBeenCalled();
      expect(activeSlot.gate.acquires.length).toBe(acquiresBeforeLocalReads);
      expect(task1Receipts).toBe(1);
      expect(getReceipts).toBe(3);
    } finally {
      slot?.breakers.onApplicationShutdown();
      await slot?.client.close();
      await closeLoopbackServer(server);
    }
  });
});
