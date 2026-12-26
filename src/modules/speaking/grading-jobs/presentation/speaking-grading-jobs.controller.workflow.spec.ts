import { Blob } from 'node:buffer';

import type { OperationId } from '@/catalog/operations/operation-id';
import type { ConcurrencyLimiterPort } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import type { DispatchObserverPort } from '@/modules/gateway/dispatch/application/dispatch-observer.port';
import { GuardedOperationDispatcher } from '@/modules/gateway/dispatch/application/dispatcher/guarded-operation-dispatcher';
import type {
  OperationTransportPort,
  TransportCall,
} from '@/modules/gateway/dispatch/application/operation-transport.port';
import { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import type { DispatchAttemptRecordPort } from '@/modules/metering/public/dispatch-attempts';
import { type SpeakingAudioAssetStoragePort } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { ProcessSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/process-speaking-grading-job';
import { SpeakingGradingJobSweep } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.sweep';
import {
  SpeakingGradingJobsHarness,
  json,
} from '../../../../../test/support/speaking/speaking-grading-jobs.controller.spec-support';
import { seededJob } from '../../../../../test/support/speaking/speaking-grading-jobs.fixtures';

describe('Speaking grading jobs HTTP flow', () => {
  const harness = new SpeakingGradingJobsHarness();

  beforeAll(() => harness.init());

  beforeEach(() => harness.reset());

  afterAll(() => harness.close());
  it('recovers submit over HTTP, dispatches through operation transport, then polls result', async () => {
    harness.queue.failNext = true;
    const response = await harness.submit();
    const accepted = json(response) as { data: { job_id: string } };
    const operationCalls: string[] = [];
    const recordWorkerDispatch = jest.fn();
    const result = seededJob('succeeded').result!;
    const transport = {
      prepare: async (operation: OperationId) => ({
        send: async (call: TransportCall) => {
          await call.onBeforeSend?.();
          operationCalls.push(operation);
          call.onResponseReceived(200);
          call.onAiServiceAttemptSettled?.({
            operation,
            outcome: 'success',
            downstreamMs: 1,
          });
          return {
            operation,
            data: result,
            downstreamMs: 1,
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          };
        },
      }),
      isUndelivered: () => false,
    } as unknown as OperationTransportPort;
    const attempts: DispatchAttemptRecordPort = {
      beginAttempt: async () => 'attempt_1',
      recordOutcome: async () => undefined,
    };
    const observer: DispatchObserverPort = {
      deadlineMsRemaining: () => undefined,
      cancelledByDeadline: () => undefined,
      downstreamRetryEvent: () => undefined,
    };
    const dispatcher = new GuardedOperationDispatcher(
      transport,
      attempts,
      new SandboxAdmission(undefined, () => undefined),
      observer,
      () => undefined,
      new DispatchAttemptPolicy(undefined, () => false),
      undefined,
      { isSuspended: async () => false },
      () => undefined,
      { hasActiveSignal: () => false },
      () => undefined,
    );
    const worker = new ProcessSpeakingGradingJob({
      repository: harness.repository,
      queue: harness.queue,
      audioRepository: harness.audioRepository,
      audioStorage: {
        readObject: async () => ({
          blob: new Blob([Buffer.from('audio bytes')], { type: 'audio/wav' }),
          filename: 'audio.wav',
          contentType: 'audio/wav',
        }),
      } satisfies Pick<SpeakingAudioAssetStoragePort, 'readObject'>,
      concurrencyLimiter: {
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      } satisfies ConcurrencyLimiterPort,
      orchestrator: new GradingOrchestrator(dispatcher, harness.idempotency),
      finalizer: {
        finalize: async () => 'landed',
        recordUndeliveredResponse: async () => undefined,
      },
      meteringTelemetry: { recordWorkerDispatch },
      recordOutcome: () => undefined,
      sandboxBudget: { release: async () => undefined },
      operationSuspension: { isSuspended: async () => false },
      recordSuspensionRefusal: () => undefined,
    });
    const sweep = new SpeakingGradingJobSweep(
      harness.repository,
      harness.queue,
      {
        release: async () => undefined,
      },
    );

    expect(response.statusCode).toBe(202);
    expect(harness.queue.enqueued).toHaveLength(0);
    const summary = await sweep.run(new Date(Date.now() + 61_000));
    expect(summary.staleQueuedEnqueued).toBe(1);
    expect(harness.queue.enqueued).toEqual([accepted.data.job_id]);
    await worker.execute({
      environment: 'production',
    });

    const polled = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/grading-jobs/${accepted.data.job_id}`,
      headers: harness.headers(),
    });
    expect(polled.statusCode).toBe(200);
    expect(json(polled)).toMatchObject({
      data: {
        job_id: accepted.data.job_id,
        status: 'succeeded',
        result: { meta: { response_id: result.meta.response_id } },
      },
    });
    expect(operationCalls).toEqual(['speaking.v2.question-grading']);
    expect(recordWorkerDispatch).toHaveBeenCalledTimes(1);
    expect(recordWorkerDispatch).toHaveBeenCalledWith({
      operation: 'speaking.v2.question-grading',
      outcome: 'success',
      downstreamMs: 1,
    });
  });
});
