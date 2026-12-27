import { Blob } from 'node:buffer';
import { createServer } from 'node:http';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { DownstreamId } from '@/downstream/downstream.types';
import { speakingGradingAdapter } from '@/downstream/speaking/speaking-grading.adapter';
import { task1GradeAdapter } from '@/downstream/writing/task1-grade.adapter';
import type {
  AiServiceRecoveryCoordinatorSnapshot,
  AiServiceRecoveryGateAcquireDecision,
  AiServiceRecoveryGateOutcome,
  AiServiceRecoveryGatePermit,
  AiServiceRecoveryGatePort,
  AiServiceRecoveryPool,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import { isDefinitelyNotDispatched } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http-errors';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { GRADIENT2_DEFAULT_CONFIG } from '@/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter';

import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';
import {
  breakerState,
  closeLoopbackServer,
  deferred,
  listenOnLoopback,
} from '../../../../../../test/support/gateway/downstream-circuit-breakers.spec-support';
import { registerHttpOperationDispatcherHooks } from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-hooks';
import {
  fakeDispatchAttempts,
  fakeSandboxBudget,
  gradeInput,
} from '../../../../../../test/support/gateway/http-operation-dispatcher.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';

const unreadableAudioFixture = fixtureJson(
  'ai-speaking',
  'grading-convert-audio.500.json',
);

class RecordingGate implements AiServiceRecoveryGatePort {
  readonly outcomes: Array<{
    readonly permit: AiServiceRecoveryGatePermit;
    readonly outcome: AiServiceRecoveryGateOutcome;
  }> = [];
  decision: AiServiceRecoveryGateAcquireDecision | undefined;
  acquireHandler:
    | ((
        pool: AiServiceRecoveryPool,
      ) => Promise<AiServiceRecoveryGateAcquireDecision>)
    | undefined;
  reportHandler: (() => Promise<void>) | undefined;

  constructor(private readonly enabledPools: readonly DownstreamId[]) {}

  isEnabled(pool: DownstreamId): boolean {
    return this.enabledPools.includes(pool);
  }

  async acquire(
    pool: AiServiceRecoveryPool,
  ): Promise<AiServiceRecoveryGateAcquireDecision> {
    if (this.acquireHandler !== undefined) return this.acquireHandler(pool);
    return (
      this.decision ?? {
        allowed: true,
        permit: { pool, generation: 1, phase: 0, recovery: true },
      }
    );
  }

  async reportOutcome(
    permit: AiServiceRecoveryGatePermit,
    outcome: AiServiceRecoveryGateOutcome,
  ): Promise<void> {
    this.outcomes.push({ permit, outcome });
    if (this.reportHandler !== undefined) await this.reportHandler();
  }

  async noteBreakerOpened(): Promise<void> {}

  async noteBreakerClosed(): Promise<void> {}

  async readCoordinatorSnapshot(): Promise<
    readonly AiServiceRecoveryCoordinatorSnapshot[]
  > {
    return [];
  }
}

function requestOptions(
  requestId: string,
  overrides: {
    readonly deadlineMs?: number;
    readonly signal?: AbortSignal;
    readonly organizationId?: string;
    readonly onBeforeSend?: () => Promise<void>;
  } = {},
) {
  return {
    requestId,
    deadlineMs: overrides.deadlineMs ?? 5_000,
    signal: overrides.signal ?? AbortSignal.timeout(5_000),
    environment: 'production' as const,
    organizationId: overrides.organizationId ?? 'org_recovery_http',
    ...(overrides.onBeforeSend === undefined
      ? {}
      : { onBeforeSend: overrides.onBeforeSend }),
  };
}

const task1Request = {
  method: 'POST' as const,
  path: '/v1/grading-feedback-task1',
  body: { topic: 'Bar Chart', essay: 'An essay.' },
};

describe('DownstreamHttpClient recovery ramp and outcome boundaries', () => {
  registerHttpOperationDispatcherHooks();

  it('returns gate-refused slots without recording a latency sample', async () => {
    const gate = new RecordingGate(['ai-writing']);
    gate.decision = { allowed: false, retryAfterMs: 50 };
    const client = new DownstreamHttpClient(
      'http://127.0.0.1:9',
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    try {
      for (let index = 0; index < 100; index += 1) {
        const error = await client
          .request(
            task1Request,
            requestOptions(`req_refused_${index}`, {
              organizationId: 'org_a1',
            }),
          )
          .catch((failure: unknown) => failure);
        expect(error).toMatchObject({
          code: 'AI_SERVICE_UNAVAILABLE',
          diagnostic: 'ai_service:recovery_ramp_refused',
          retryAfterMs: 50,
        });
        expect(isDefinitelyNotDispatched(error)).toBe(true);
      }
      expect(client.concurrencySnapshot()).toEqual([
        expect.objectContaining({
          origin: 'http://127.0.0.1:9',
          limit: GRADIENT2_DEFAULT_CONFIG.initialLimit,
          inFlight: 0,
          rttMinMs: 0,
          rttAvgMs: 0,
        }),
      ]);

      // A fresh process whose first ten calls are refused likewise keeps the
      // default limit and an untouched baseline.
      const freshGate = new RecordingGate(['ai-writing']);
      freshGate.decision = { allowed: false, retryAfterMs: 50 };
      const freshClient = new DownstreamHttpClient(
        'http://127.0.0.1:9',
        undefined,
        {},
        GRADIENT2_DEFAULT_CONFIG,
        undefined,
        freshGate,
      );
      try {
        for (let index = 0; index < 10; index += 1) {
          await freshClient
            .request(
              task1Request,
              requestOptions(`req_fresh_${index}`, {
                organizationId: 'org_a1_fresh',
              }),
            )
            .catch(() => undefined);
        }
        expect(freshClient.concurrencySnapshot()[0]).toMatchObject({
          limit: GRADIENT2_DEFAULT_CONFIG.initialLimit,
          rttMinMs: 0,
          rttAvgMs: 0,
        });
      } finally {
        await freshClient.close();
      }
    } finally {
      await client.close();
    }
  });

  it('releases the slot and captures RTT before waiting on the recovery outcome report', async () => {
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RecordingGate(['ai-writing']);
    const reportStarted = deferred();
    const releaseReport = deferred();
    gate.reportHandler = async () => {
      reportStarted.resolve();
      await releaseReport.promise;
    };
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    try {
      const pending = client.request(
        task1Request,
        requestOptions('req_rtt_boundary', { organizationId: 'org_a2' }),
      );
      await reportStarted.promise;
      // The slot is back and its latency is already sampled while the report is
      // still pending, so the report's own duration cannot reach the sample.
      const whileReporting = client.concurrencySnapshot()[0];
      expect(whileReporting).toMatchObject({ inFlight: 0 });
      expect(whileReporting?.rttAvgMs).toBeGreaterThan(0);
      releaseReport.resolve();
      await expect(pending).resolves.toMatchObject({ status: 200 });
      expect(client.concurrencySnapshot()[0]).toEqual(whileReporting);
      expect(gate.outcomes).toHaveLength(1);
    } finally {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reports no recovery outcome for a caller abort but treats a deadline timeout as a provider failure', async () => {
    const firstArrived = deferred();
    const secondArrived = deferred();
    let onRequest = () => firstArrived.resolve();
    const server = createServer((request, _response) => {
      request.resume();
      request.on('end', () => {
        onRequest();
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RecordingGate(['ai-writing']);
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    try {
      const controller = new AbortController();
      const aborted = client.request(
        task1Request,
        requestOptions('req_caller_abort', {
          signal: controller.signal,
          organizationId: 'org_abort',
        }),
      );
      await firstArrived.promise;
      controller.abort();
      await expect(aborted).rejects.toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
      });
      expect(gate.outcomes).toEqual([]);

      onRequest = () => secondArrived.resolve();
      const deadline = new AbortController();
      const timedOut = client.request(
        task1Request,
        requestOptions('req_deadline_timeout', {
          signal: deadline.signal,
          organizationId: 'org_timeout',
        }),
      );
      // The deadline passes only once the provider holds the request. A real
      // short timer could fire before the send on a loaded machine, and that is
      // a different outcome. The reason is what `AbortSignal.timeout` gives.
      await secondArrived.promise;
      deadline.abort(new DOMException('deadline passed', 'TimeoutError'));
      await expect(timedOut).rejects.toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
      });
      expect(gate.outcomes).toHaveLength(1);
      expect(gate.outcomes[0]).toMatchObject({ outcome: 'provider_failure' });
    } finally {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reports a connection reset after the request left as a provider failure', async () => {
    const arrived = deferred();
    const server = createServer((request, _response) => {
      const socket = request.socket;
      request.resume();
      request.on('end', () => {
        arrived.resolve();
        socket.destroy();
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RecordingGate(['ai-writing']);
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    try {
      await expect(
        client.request(
          task1Request,
          requestOptions('req_reset_after_send', {
            organizationId: 'org_reset_after_send',
          }),
        ),
      ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
      await arrived.promise;
      expect(gate.outcomes).toHaveLength(1);
      expect(gate.outcomes[0]).toMatchObject({ outcome: 'provider_failure' });
    } finally {
      await client.close();
      await closeLoopbackServer(server);
    }
  });

  it('reports a connection reset after a 200 header and partial body as a provider failure', async () => {
    const server = createServer((request, response) => {
      const socket = request.socket;
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.flushHeaders();
        response.write('{"partial":', () => {
          socket.destroy();
        });
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RecordingGate(['ai-writing']);
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    try {
      await expect(
        client.request(
          task1Request,
          requestOptions('req_reset_mid_body', {
            organizationId: 'org_reset_mid_body',
          }),
        ),
      ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
      expect(gate.outcomes).toHaveLength(1);
      expect(gate.outcomes[0]).toMatchObject({ outcome: 'provider_failure' });
    } finally {
      await client.close();
      await closeLoopbackServer(server);
    }
  });

  it('calls parseError only for a non-2xx response that holds a recovery permit', async () => {
    let status = 200;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      });
    });
    const origin = await listenOnLoopback(server);
    const parseError = jest.fn(() => {
      throw new Error('parseError must not run for a 2xx answer');
    });
    const gate = new RecordingGate(['ai-writing']);
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    const ungated = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
    );
    try {
      await expect(
        client.request(task1Request, {
          ...requestOptions('req_parse_2xx', { organizationId: 'org_parse' }),
          parseError,
        }),
      ).resolves.toMatchObject({ status: 200 });
      await expect(
        ungated.request(task1Request, {
          ...requestOptions('req_parse_ungated', {
            organizationId: 'org_parse',
          }),
          parseError,
        }),
      ).resolves.toMatchObject({ status: 200 });
      expect(parseError).not.toHaveBeenCalled();
      expect(gate.outcomes).toHaveLength(1);
      expect(gate.outcomes[0]).toMatchObject({ outcome: 'success' });

      status = 503;
      const classify = jest.fn(() => ({
        code: 'NOT_FOUND' as const,
        message: 'not found',
        retryable: false,
      }));
      await expect(
        client.request(task1Request, {
          ...requestOptions('req_parse_503', { organizationId: 'org_parse' }),
          parseError: classify,
        }),
      ).resolves.toMatchObject({ status: 503 });
      expect(classify).toHaveBeenCalledWith(503, { ok: true });
      expect(gate.outcomes).toHaveLength(2);
      expect(gate.outcomes[1]).toMatchObject({ outcome: 'provider_failure' });
    } finally {
      await client.close();
      await ungated.close();
      await closeLoopbackServer(server);
    }
  });

  it('stops before the send when the permit wait outlives the caller signal or the deadline', async () => {
    let serverRequests = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        serverRequests += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RecordingGate(['ai-writing']);
    const onBeforeSend = jest.fn(async () => undefined);
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    try {
      const acquireStarted = deferred();
      const releaseAcquire = deferred();
      gate.acquireHandler = async (pool) => {
        acquireStarted.resolve();
        await releaseAcquire.promise;
        return {
          allowed: true,
          permit: { pool, generation: 1, phase: 0, recovery: true },
        };
      };
      const controller = new AbortController();
      const aborted = client.request(
        task1Request,
        requestOptions('req_wait_abort', {
          signal: controller.signal,
          organizationId: 'org_wait_abort',
          onBeforeSend,
        }),
      );
      await acquireStarted.promise;
      controller.abort();
      releaseAcquire.resolve();
      await expect(aborted).rejects.toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
      });
      expect(onBeforeSend).not.toHaveBeenCalled();
      expect(serverRequests).toBe(0);
      expect(gate.outcomes).toEqual([]);

      const secondStarted = deferred();
      const secondRelease = deferred();
      gate.acquireHandler = async (pool) => {
        secondStarted.resolve();
        await secondRelease.promise;
        return {
          allowed: true,
          permit: { pool, generation: 1, phase: 0, recovery: true },
        };
      };
      const expired = client.request(
        task1Request,
        requestOptions('req_wait_deadline', {
          deadlineMs: 5,
          organizationId: 'org_wait_deadline',
          onBeforeSend,
        }),
      );
      await secondStarted.promise;
      // real-timer-ok: let the real 5 ms request deadline pass while the gate still holds the permit.
      await new Promise((resolve) => setTimeout(resolve, 20));
      secondRelease.resolve();
      await expect(expired).rejects.toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
      });
      expect(onBeforeSend).not.toHaveBeenCalled();
      expect(serverRequests).toBe(0);
      expect(gate.outcomes).toEqual([]);
    } finally {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe('when the pre-send hook holds the recovery permit', () => {
    const permitOf = (generation: number): AiServiceRecoveryGatePermit => ({
      pool: 'ai-writing',
      generation,
      phase: 0,
      recovery: true,
    });

    async function sendWithHook(input: {
      readonly hookMs: number;
      readonly deadlineMs: number;
      readonly decide: (
        call: number,
        clock: { now: number },
      ) => AiServiceRecoveryGateAcquireDecision;
    }) {
      const clock = { now: 1_000 };
      const now = jest
        .spyOn(performance, 'now')
        .mockImplementation(() => clock.now);
      let receipts = 0;
      let acquires = 0;
      const server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          receipts += 1;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"ok":true}');
        });
      });
      const gate = new RecordingGate(['ai-writing']);
      gate.acquireHandler = async () => {
        acquires += 1;
        return input.decide(acquires, clock);
      };
      const client = new DownstreamHttpClient(
        await listenOnLoopback(server),
        undefined,
        {},
        GRADIENT2_DEFAULT_CONFIG,
        undefined,
        gate,
      );
      try {
        const result = await client
          .request(
            task1Request,
            requestOptions('req_held_permit', {
              deadlineMs: input.deadlineMs,
              onBeforeSend: async () => {
                clock.now += input.hookMs;
              },
            }),
          )
          .catch((error: unknown) => error);
        return { result, receipts, acquires, outcomes: gate.outcomes };
      } finally {
        now.mockRestore();
        await client.close();
        await closeLoopbackServer(server);
      }
    }

    it('sends on the first permit when the hook is quick', async () => {
      const sent = await sendWithHook({
        hookMs: 50,
        deadlineMs: 5_000,
        decide: (call) => ({ allowed: true, permit: permitOf(call) }),
      });
      expect(sent.result).toMatchObject({ status: 200 });
      expect(sent).toMatchObject({ receipts: 1, acquires: 1 });
      expect(sent.outcomes).toEqual([
        { permit: permitOf(1), outcome: 'success' },
      ]);
    });

    it('waits for a new permit instead of sending on one the hook held too long', async () => {
      const sent = await sendWithHook({
        hookMs: 51,
        deadlineMs: 5_000,
        decide: (call) =>
          call === 2
            ? { allowed: false, retryAfterMs: 1 }
            : { allowed: true, permit: permitOf(call) },
      });
      expect(sent.result).toMatchObject({ status: 200 });
      expect(sent).toMatchObject({ receipts: 1, acquires: 3 });
      expect(sent.outcomes).toEqual([
        { permit: permitOf(3), outcome: 'success' },
      ]);
    });

    it('sends nothing when no new permit arrives before the deadline', async () => {
      const sent = await sendWithHook({
        hookMs: 100,
        deadlineMs: 1_000,
        decide: (call, clock) => {
          if (call === 1) return { allowed: true, permit: permitOf(call) };
          clock.now += 500;
          return { allowed: false, retryAfterMs: 1 };
        },
      });
      expect(sent.result).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
      expect(isDefinitelyNotDispatched(sent.result)).toBe(true);
      expect(sent).toMatchObject({ receipts: 0, acquires: 3, outcomes: [] });
    });
  });

  it('reports no recovery outcome for unreadable Speaking audio while the breaker also ignores it', async () => {
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify(unreadableAudioFixture));
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RecordingGate(['ai-speaking']);
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    const breakers = new DownstreamCircuitBreakers(() => 0, gate);
    const dispatcher = createHttpOperationDispatcher(
      client,
      { mint: async () => 'internal-token' },
      [task1GradeAdapter, speakingGradingAdapter],
      fakeDispatchAttempts().recorder,
      fakeSandboxBudget(),
      undefined,
      () => 0,
      breakers,
    );
    const context = createRequestContext({
      requestId: 'req_unreadable_audio',
      receivedAt: new Date(),
      deadlineMs: 60_000,
      organizationId: 'org_unreadable_audio',
      userId: 'student-1',
      identityMode: 'declared_id',
      environment: 'production',
      scopes: ['speaking.grade'],
    });
    const speakingInput = {
      audio: {
        blob: new Blob(['audio'], { type: 'audio/wav' }),
        filename: 'audio.wav',
        contentType: 'audio/wav',
      },
      part: 1,
      questionId: 'question-1',
    };
    try {
      for (let index = 0; index < 25; index += 1) {
        await expect(
          dispatcher.dispatch('speaking.grading', speakingInput, context),
        ).rejects.toMatchObject({ code: 'AUDIO_UNREADABLE' });
      }
      expect(gate.outcomes).toEqual([]);
      expect(await breakerState('speaking.grading')).toBe('0');
    } finally {
      breakers.onApplicationShutdown();
      await client.close();
      await closeLoopbackServer(server);
    }
  });

  it('keeps the task1 adapter dispatch working through the shared recovery gate', async () => {
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify(
            fixtureJson('ai-writing', 'grade-task1.response.json'),
          ),
        );
      });
    });
    const origin = await listenOnLoopback(server);
    const gate = new RecordingGate(['ai-writing']);
    const client = new DownstreamHttpClient(
      origin,
      undefined,
      {},
      GRADIENT2_DEFAULT_CONFIG,
      undefined,
      gate,
    );
    const dispatcher = createHttpOperationDispatcher(
      client,
      { mint: async () => 'internal-token' },
      [task1GradeAdapter],
      fakeDispatchAttempts().recorder,
      fakeSandboxBudget(),
      undefined,
      () => 0,
      new DownstreamCircuitBreakers(() => 0, gate),
    );
    try {
      const result = await dispatcher.dispatch(
        'writing.task1.grade',
        gradeInput,
        createRequestContext({
          requestId: 'req_task1_recovery',
          receivedAt: new Date(),
          deadlineMs: 60_000,
          organizationId: 'org_task1_recovery',
          userId: 'student-1',
          identityMode: 'declared_id',
          environment: 'production',
          scopes: ['speaking.grade'],
        }),
      );
      expect(result).toMatchObject({ operation: 'writing.task1.grade' });
      expect(gate.outcomes).toHaveLength(1);
      expect(gate.outcomes[0]?.outcome).toBe('success');
    } finally {
      await client.close();
      await closeLoopbackServer(server);
    }
  });
});
