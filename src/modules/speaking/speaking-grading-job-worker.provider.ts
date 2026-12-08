import type { FactoryProvider } from '@nestjs/common';

import {
  CONCURRENCY_LIMITER,
  type ConcurrencyLimiterPort,
} from '@/modules/gateway/admission/application/concurrency-limiter.port';
import {
  GRADING_ORCHESTRATOR,
  type GradingOrchestratorPort,
} from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import {
  OPERATION_SUSPENSION,
  OPERATION_SUSPENSION_REFUSAL_RECORDER,
  type OperationSuspensionPort,
  type OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/public/graded-pipeline';
import {
  SANDBOX_DISPATCH_BUDGET,
  type SandboxDispatchBudgetPort,
} from '@/modules/gateway/public/sandbox-dispatch-budget';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import {
  METERING_TELEMETRY,
  type MeteringTelemetryPort,
} from '@/modules/metering/usage-recording/application/ports/metering-telemetry.port';
import {
  SPEAKING_AUDIO_ASSET_STORAGE,
  SPEAKING_AUDIO_UPLOAD_REPOSITORY,
  type SpeakingAudioAssetStoragePort,
  type SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { ProcessSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/process-speaking-grading-job';
import {
  type RecordSpeakingGradingJobOutcome,
  SPEAKING_GRADING_JOB_METRICS_RECORDER,
  SPEAKING_GRADING_JOB_OUTCOME_RECORDER,
  SPEAKING_GRADING_JOB_QUEUE,
  SPEAKING_GRADING_JOB_REPOSITORY,
  type SpeakingGradingJobMetricsPort,
  type SpeakingGradingJobQueuePort,
  type SpeakingGradingJobRepositoryPort,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

export const speakingGradingJobWorkerProvider: FactoryProvider<ProcessSpeakingGradingJob> =
  {
    provide: ProcessSpeakingGradingJob,
    inject: [
      SPEAKING_GRADING_JOB_REPOSITORY,
      SPEAKING_GRADING_JOB_QUEUE,
      SPEAKING_AUDIO_UPLOAD_REPOSITORY,
      SPEAKING_AUDIO_ASSET_STORAGE,
      CONCURRENCY_LIMITER,
      GRADING_ORCHESTRATOR,
      METERING_FINALIZER,
      METERING_TELEMETRY,
      SPEAKING_GRADING_JOB_OUTCOME_RECORDER,
      SPEAKING_GRADING_JOB_METRICS_RECORDER,
      SANDBOX_DISPATCH_BUDGET,
      OPERATION_SUSPENSION,
      OPERATION_SUSPENSION_REFUSAL_RECORDER,
    ],
    useFactory: (
      repository: SpeakingGradingJobRepositoryPort,
      queue: SpeakingGradingJobQueuePort,
      audioRepository: SpeakingAudioUploadRepositoryPort,
      audioStorage: SpeakingAudioAssetStoragePort,
      concurrencyLimiter: ConcurrencyLimiterPort,
      orchestrator: GradingOrchestratorPort,
      finalizer: MeteringFinalizerPort,
      meteringTelemetry: MeteringTelemetryPort,
      recordOutcome: RecordSpeakingGradingJobOutcome,
      recordMetrics: SpeakingGradingJobMetricsPort,
      sandboxBudget: SandboxDispatchBudgetPort,
      operationSuspension: OperationSuspensionPort,
      recordSuspensionRefusal: OperationSuspensionRefusalRecorder,
    ) =>
      new ProcessSpeakingGradingJob({
        repository,
        queue,
        audioRepository,
        audioStorage,
        concurrencyLimiter,
        orchestrator,
        finalizer,
        meteringTelemetry,
        recordOutcome,
        recordMetrics,
        sandboxBudget,
        operationSuspension,
        recordSuspensionRefusal,
      }),
  };
