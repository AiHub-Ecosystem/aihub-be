import { createServer } from 'node:http';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import { task1GradeAdapter } from '@/downstream/writing/task1-grade.adapter';
import { createPracticeSessionExerciseAdapter } from '@/downstream/writing/writing-micro-exercises.adapters';
import type {
  AiServiceRecoveryCoordinatorSnapshot,
  AiServiceRecoveryGateAcquireDecision,
  AiServiceRecoveryGateOutcome,
  AiServiceRecoveryGatePermit,
  AiServiceRecoveryGatePort,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import { HttpOperationTransport } from '@/modules/gateway/dispatch/infrastructure/dispatcher/http-operation-dispatcher';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { GRADIENT2_DEFAULT_CONFIG } from '@/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';

import { fakeWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/testing/writing-practice-routing.fake';
import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';
import {
  breakerState,
  closeLoopbackServer,
  listenOnLoopback,
} from '../../../../../../test/support/gateway/downstream-circuit-breakers.spec-support';
import { registerHttpOperationDispatcherHooks } from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  context,
  gradeInput,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';

const PREVIEW_ORGANIZATION = 'org_preview_scope';
const PREVIEW_SESSION = '11111111-1111-4111-8111-111111111111';
const PRACTICE = createPracticeSessionExerciseAdapter.operation;
const previewFixture = fixtureJson(
  'ai-writing',
  'micro-session-v3-gap-filling.response.json',
);
const selection = {
  topic: 'Environment',
  writing_task: 2,
  criterion: 'coherence_cohesion',
  error_code: 'CC03',
} as const;

function previewContext() {
  return createRequestContext({
    requestId: 'req_preview_scope',
    receivedAt: new Date(),
    deadlineMs: 5_000,
    organizationId: PREVIEW_ORGANIZATION,
    environment: 'sandbox',
    userId: 'learner_preview',
    identityMode: 'declared_id',
    scopes: ['writing.exercise'],
  });
}

function fakeGate(initialAllowed = true): AiServiceRecoveryGatePort & {
  readonly acquires: string[];
  readonly outcomes: Array<{
    readonly pool: string;
    readonly outcome: AiServiceRecoveryGateOutcome;
  }>;
  readonly opened: string[];
  readonly closed: string[];
  setAllowed(allowed: boolean): void;
} {
  let allowed = initialAllowed;
  const acquires: string[] = [];
  const outcomes: Array<{
    readonly pool: string;
    readonly outcome: AiServiceRecoveryGateOutcome;
  }> = [];
  const opened: string[] = [];
  const closed: string[] = [];
  return {
    acquires,
    outcomes,
    opened,
    closed,
    setAllowed: (next) => {
      allowed = next;
    },
    isEnabled: (pool) => pool === 'ai-writing' || pool === 'ai-speaking',
    acquire: async (pool): Promise<AiServiceRecoveryGateAcquireDecision> => {
      acquires.push(pool);
      if (!allowed) return { allowed: false, retryAfterMs: 2_000 };
      const permit: AiServiceRecoveryGatePermit = {
        pool,
        generation: 1,
        phase: 0,
        recovery: true,
      };
      return { allowed: true, permit };
    },
    reportOutcome: async (
      permit: AiServiceRecoveryGatePermit,
      outcome: AiServiceRecoveryGateOutcome,
    ): Promise<void> => {
      outcomes.push({ pool: permit.pool, outcome });
    },
    noteBreakerOpened: async (pool): Promise<void> => {
      opened.push(pool);
    },
    noteBreakerClosed: async (pool): Promise<void> => {
      closed.push(pool);
    },
    readCoordinatorSnapshot: async (): Promise<
      readonly AiServiceRecoveryCoordinatorSnapshot[]
    > => [],
  };
}

describe('Writing practice preview stays outside the shared recovery ramp', () => {
  registerHttpOperationDispatcherHooks();

  it('keeps preview requests out of the gate and preview failures out of ai-writing recovery', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    let breakers: DownstreamCircuitBreakers | undefined;
    let client: DownstreamHttpClient | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    try {
      const gate = fakeGate();
      breakers = new DownstreamCircuitBreakers(() => 0, gate);
      let previewStatus = 503;
      let previewReceipts = 0;
      server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          previewReceipts += 1;
          response.writeHead(previewStatus, {
            'content-type': 'application/json',
          });
          response.end(
            previewStatus === 200
              ? JSON.stringify(previewFixture)
              : '{"error_code":"unavailable"}',
          );
        });
      });
      const origin = await listenOnLoopback(server);
      client = new DownstreamHttpClient(
        {
          'ai-writing': origin,
          'ai-writing-practice-preview': origin,
        },
        undefined,
        {},
        GRADIENT2_DEFAULT_CONFIG,
        undefined,
        gate,
      );
      const transport = new HttpOperationTransport(
        client,
        { mint: async () => 'standard-token' },
        [createPracticeSessionExerciseAdapter],
        breakers,
        undefined,
        {
          organizationIds: new Set([PREVIEW_ORGANIZATION]),
          previewTokenIssuer: { mint: async () => 'preview-token' },
          routing: fakeWritingPracticeRouting(),
        },
      );
      const previewRequest = async () => {
        const requestContext = previewContext();
        const prepared = await transport.prepare(
          PRACTICE,
          {
            ...selection,
            session_id: PREVIEW_SESSION,
            exercise_index: 2,
          },
          requestContext,
        );
        return prepared.send({
          deadlineMs: 5_000,
          signal: requestContext.signal,
          onResponseReceived: () => undefined,
        });
      };

      for (let index = 0; index < 20; index += 1) {
        await expect(previewRequest()).rejects.toMatchObject({
          code: 'AI_SERVICE_ERROR',
          downstreamStatus: 503,
        });
      }
      expect(previewReceipts).toBe(20);
      expect(await breakerState(`${PRACTICE}:preview`)).toBe('1');
      expect(await breakerState('writing.task1.grade')).toBe('0');
      expect(gate.acquires).toEqual([]);
      expect(gate.outcomes).toEqual([]);
      expect(gate.opened).toEqual([]);
      expect(gate.closed).toEqual([]);

      // A preview recovery success closes only the preview breaker; the
      // shared ai-writing recovery state is never touched.
      await jest.advanceTimersByTimeAsync(30_000);
      previewStatus = 200;
      await expect(previewRequest()).resolves.toMatchObject({
        operation: PRACTICE,
      });
      expect(await breakerState(`${PRACTICE}:preview`)).toBe('0');
      expect(gate.acquires).toEqual([]);
      expect(gate.outcomes).toEqual([]);
      expect(gate.opened).toEqual([]);
      expect(gate.closed).toEqual([]);
    } finally {
      jest.useRealTimers();
      breakers?.onApplicationShutdown();
      await client?.close();
      await closeLoopbackServer(server);
    }
  });

  it('keeps ai-writing admission and breaker state independent from the preview breaker', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    let breakers: DownstreamCircuitBreakers | undefined;
    let client: DownstreamHttpClient | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    try {
      const gate = fakeGate(false);
      breakers = new DownstreamCircuitBreakers(() => 0, gate);
      let previewReceipts = 0;
      let task1Receipts = 0;
      server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          if (request.url === '/v1/grading-feedback-task1') {
            task1Receipts += 1;
            response.writeHead(503, {
              'content-type': 'application/json',
            });
            response.end('{}');
            return;
          }
          previewReceipts += 1;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(previewFixture));
        });
      });
      const origin = await listenOnLoopback(server);
      client = new DownstreamHttpClient(
        {
          'ai-writing': origin,
          'ai-writing-practice-preview': origin,
        },
        undefined,
        {},
        GRADIENT2_DEFAULT_CONFIG,
        undefined,
        gate,
      );
      const previewTransport = new HttpOperationTransport(
        client,
        { mint: async () => 'standard-token' },
        [createPracticeSessionExerciseAdapter],
        breakers,
        undefined,
        {
          organizationIds: new Set([PREVIEW_ORGANIZATION]),
          previewTokenIssuer: { mint: async () => 'preview-token' },
          routing: fakeWritingPracticeRouting(),
        },
      );
      const previewRequest = async () => {
        const requestContext = previewContext();
        const prepared = await previewTransport.prepare(
          PRACTICE,
          {
            ...selection,
            session_id: PREVIEW_SESSION,
            exercise_index: 2,
          },
          requestContext,
        );
        return prepared.send({
          deadlineMs: 5_000,
          signal: requestContext.signal,
          onResponseReceived: () => undefined,
        });
      };
      const dispatcher = createHttpOperationDispatcher(
        client,
        { mint: async () => 'standard-token' },
        [task1GradeAdapter],
        noOpDispatchAttemptRecord,
        undefined,
        undefined,
        () => 0,
        breakers,
      );
      const task1 = () =>
        dispatcher.dispatch('writing.task1.grade', gradeInput, context(5_000));

      // The shared ramp refuses ai-writing; preview still dispatches and its
      // success never reports a recovery outcome for any pool.
      await expect(task1()).rejects.toMatchObject({
        code: 'AI_SERVICE_UNAVAILABLE',
        diagnostic: 'ai_service:recovery_ramp_refused',
        retryable: true,
      });
      expect(task1Receipts).toBe(0);
      await expect(previewRequest()).resolves.toMatchObject({
        operation: PRACTICE,
      });
      expect(previewReceipts).toBe(1);
      expect(gate.acquires).toEqual(['ai-writing']);
      expect(gate.outcomes).toEqual([]);

      // Open the ai-writing breaker through real provider failures. The
      // preview breaker remains closed and preview keeps dispatching.
      gate.setAllowed(true);
      for (let index = 0; index < 20; index += 1) {
        await expect(task1()).rejects.toMatchObject({
          code: 'AI_SERVICE_ERROR',
          downstreamStatus: 503,
        });
      }
      expect(task1Receipts).toBe(20);
      expect(await breakerState('writing.task1.grade')).toBe('1');
      expect(gate.opened).toEqual(['ai-writing']);
      expect(await breakerState(`${PRACTICE}:preview`)).toBe('0');

      await expect(previewRequest()).resolves.toMatchObject({
        operation: PRACTICE,
      });
      expect(previewReceipts).toBe(2);
      expect(await breakerState(`${PRACTICE}:preview`)).toBe('0');
      expect(gate.outcomes.every((entry) => entry.pool === 'ai-writing')).toBe(
        true,
      );
      expect(
        gate.outcomes.some((entry) => entry.outcome === 'provider_failure'),
      ).toBe(true);
    } finally {
      jest.useRealTimers();
      breakers?.onApplicationShutdown();
      await client?.close();
      await closeLoopbackServer(server);
    }
  });
});
