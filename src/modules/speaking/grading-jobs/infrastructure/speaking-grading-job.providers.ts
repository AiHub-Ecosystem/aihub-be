import type { Provider } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { internalError } from '@/common/errors/app-error';
import { appConfig } from '@/config/runtime-configuration';
import {
  GRADED_ADMISSION,
  type GradedAdmissionPort,
} from '@/modules/gateway/admission/application/graded-admission.port';
import {
  SANDBOX_DISPATCH_BUDGET,
  type SandboxDispatchBudgetPort,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import {
  OPERATION_SUSPENSION,
  OPERATION_SUSPENSION_REFUSAL_RECORDER,
  type OperationSuspensionPort,
  type OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/public/graded-pipeline';
import {
  OUTSTANDING_QUOTA_RESERVATIONS,
  type OutstandingQuotaReservationRegistry,
} from '@/modules/gateway/public/outstanding-quota-reservations';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';
import {
  SPEAKING_AUDIO_UPLOAD_REPOSITORY,
  type SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { GetSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/get-speaking-grading-job';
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
import { SpeakingGradingJobSweep } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.sweep';
import { SubmitSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/submit-speaking-grading-job';
import { SPEAKING_GRADING_JOB_REPOSITORY_PROVIDER } from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-repository.provider';
import { BullmqSpeakingGradingJobConsumer } from '@/modules/speaking/grading-jobs/infrastructure/queue/bullmq-speaking-grading-job.consumer';
import { BullmqSpeakingGradingJobQueue } from '@/modules/speaking/grading-jobs/infrastructure/queue/bullmq-speaking-grading-job.queue';
import {
  SpeakingGradingJobQueueAgeRegistrar,
  recordSpeakingGradingJobMetrics,
  recordSpeakingGradingJobOutcome,
} from '@/modules/speaking/grading-jobs/infrastructure/speaking-grading-job-metrics';
import { SpeakingGradingJobSweepScheduler } from '@/modules/speaking/grading-jobs/infrastructure/speaking-grading-job-sweep-scheduler';
import { SpeakingQuotaReservationRegistration } from '@/modules/speaking/grading-jobs/infrastructure/speaking-quota-reservation-registration';
import {
  SPEAKING_V2_RESULT_OWNERSHIP,
  type SpeakingV2ResultOwnershipPort,
} from '@/modules/speaking/grading/application/speaking-v2-result-ownership.port';
import { EraseSpeakingGradingJobs } from '@/modules/speaking/public/speaking-grading-job-erasure';
import { EraseSpeakingResultOwnership } from '@/modules/speaking/public/speaking-result-ownership-erasure';
import { speakingGradingJobWorkerProvider } from '@/modules/speaking/speaking-grading-job-worker.provider';

/**
 * Jobs a worker grades at once in this process, per Environment queue. The
 * Organization's Concurrency permit still bounds each Organization.
 * ponytail: fixed per process; make it configuration when worker load is measured.
 */
const SPEAKING_GRADING_JOB_CONCURRENCY = 4;

/** Without Redis the queue refuses; submit still answers 202 and the sweep re-enqueues later. */
const UNAVAILABLE_QUEUE: SpeakingGradingJobQueuePort = {
  enqueue: async () =>
    Promise.reject(internalError('Speaking grading job queue is unavailable')),
};

/** Queue, worker and sweep run only outside tests and with Redis configured. */
function backgroundEnabled(
  configuration: ConfigType<typeof appConfig>,
  connections: RuntimeConnectionConfigurationPort,
): string | undefined {
  const url = connections.redisUrl?.trim();
  return configuration.NODE_ENV !== 'test' && url !== undefined && url !== ''
    ? url
    : undefined;
}

/** Providers for the async Speaking grading job (ADR-0159). */
export const SPEAKING_GRADING_JOB_PROVIDERS: Provider[] = [
  SPEAKING_GRADING_JOB_REPOSITORY_PROVIDER,
  {
    provide: SpeakingGradingJobQueueAgeRegistrar,
    inject: [SPEAKING_GRADING_JOB_REPOSITORY],
    useFactory: (repository: SpeakingGradingJobRepositoryPort) =>
      new SpeakingGradingJobQueueAgeRegistrar(repository),
  },
  {
    provide: EraseSpeakingGradingJobs,
    inject: [SPEAKING_GRADING_JOB_REPOSITORY],
    useFactory: (repository: SpeakingGradingJobRepositoryPort) =>
      new EraseSpeakingGradingJobs(repository),
  },
  {
    provide: EraseSpeakingResultOwnership,
    inject: [SPEAKING_V2_RESULT_OWNERSHIP],
    useFactory: (repository: SpeakingV2ResultOwnershipPort) =>
      new EraseSpeakingResultOwnership(repository),
  },
  {
    provide: SpeakingQuotaReservationRegistration,
    inject: [OUTSTANDING_QUOTA_RESERVATIONS, SPEAKING_GRADING_JOB_REPOSITORY],
    useFactory: (
      registry: OutstandingQuotaReservationRegistry,
      repository: SpeakingGradingJobRepositoryPort,
    ): SpeakingQuotaReservationRegistration =>
      new SpeakingQuotaReservationRegistration(registry, repository),
  },
  {
    provide: SPEAKING_GRADING_JOB_QUEUE,
    inject: [appConfig.KEY, RUNTIME_CONNECTION_CONFIGURATION],
    useFactory: (
      configuration: ConfigType<typeof appConfig>,
      connections: RuntimeConnectionConfigurationPort,
    ): SpeakingGradingJobQueuePort => {
      const url = backgroundEnabled(configuration, connections);
      return url === undefined
        ? UNAVAILABLE_QUEUE
        : new BullmqSpeakingGradingJobQueue(url);
    },
  },
  {
    provide: SubmitSpeakingGradingJob,
    inject: [
      SPEAKING_GRADING_JOB_REPOSITORY,
      SPEAKING_GRADING_JOB_QUEUE,
      SPEAKING_AUDIO_UPLOAD_REPOSITORY,
      GRADED_ADMISSION,
      SANDBOX_DISPATCH_BUDGET,
      IDEMPOTENCY_SERVICE,
      OPERATION_SUSPENSION,
      OPERATION_SUSPENSION_REFUSAL_RECORDER,
      appConfig.KEY,
    ],
    useFactory: (
      repository: SpeakingGradingJobRepositoryPort,
      queue: SpeakingGradingJobQueuePort,
      audio: SpeakingAudioUploadRepositoryPort,
      admission: GradedAdmissionPort,
      sandboxBudget: SandboxDispatchBudgetPort,
      idempotency: IdempotencyServicePort,
      operationSuspension: OperationSuspensionPort,
      recordSuspensionRefusal: OperationSuspensionRefusalRecorder,
      configuration: ConfigType<typeof appConfig>,
    ) =>
      new SubmitSpeakingGradingJob(
        repository,
        queue,
        audio,
        admission,
        sandboxBudget,
        idempotency,
        operationSuspension,
        recordSuspensionRefusal,
        {
          organizationLimit:
            configuration.AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT,
          environmentLimit:
            configuration.AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT,
          durationEstimateSeconds:
            configuration.AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS,
        },
      ),
  },
  {
    provide: GetSpeakingGradingJob,
    inject: [SPEAKING_GRADING_JOB_REPOSITORY],
    useFactory: (repository: SpeakingGradingJobRepositoryPort) =>
      new GetSpeakingGradingJob(repository),
  },
  {
    provide: SPEAKING_GRADING_JOB_OUTCOME_RECORDER,
    useValue: recordSpeakingGradingJobOutcome,
  },
  {
    provide: SPEAKING_GRADING_JOB_METRICS_RECORDER,
    useValue: recordSpeakingGradingJobMetrics,
  },
  speakingGradingJobWorkerProvider,
  {
    provide: SpeakingGradingJobSweep,
    inject: [
      SPEAKING_GRADING_JOB_REPOSITORY,
      SPEAKING_GRADING_JOB_QUEUE,
      SANDBOX_DISPATCH_BUDGET,
      SPEAKING_GRADING_JOB_OUTCOME_RECORDER,
      SPEAKING_GRADING_JOB_METRICS_RECORDER,
    ],
    useFactory: (
      repository: SpeakingGradingJobRepositoryPort,
      queue: SpeakingGradingJobQueuePort,
      sandboxBudget: SandboxDispatchBudgetPort,
      recordOutcome: RecordSpeakingGradingJobOutcome,
      recordMetrics: SpeakingGradingJobMetricsPort,
    ) =>
      new SpeakingGradingJobSweep(
        repository,
        queue,
        sandboxBudget,
        recordOutcome,
        recordMetrics,
      ),
  },
  {
    provide: SpeakingGradingJobSweepScheduler,
    inject: [
      SpeakingGradingJobSweep,
      appConfig.KEY,
      RUNTIME_CONNECTION_CONFIGURATION,
    ],
    useFactory: (
      sweep: SpeakingGradingJobSweep,
      configuration: ConfigType<typeof appConfig>,
      connections: RuntimeConnectionConfigurationPort,
    ): SpeakingGradingJobSweepScheduler | object =>
      backgroundEnabled(configuration, connections) === undefined
        ? {}
        : new SpeakingGradingJobSweepScheduler(sweep),
  },
  {
    provide: BullmqSpeakingGradingJobConsumer,
    inject: [
      ProcessSpeakingGradingJob,
      appConfig.KEY,
      RUNTIME_CONNECTION_CONFIGURATION,
    ],
    useFactory: (
      processor: ProcessSpeakingGradingJob,
      configuration: ConfigType<typeof appConfig>,
      connections: RuntimeConnectionConfigurationPort,
    ): BullmqSpeakingGradingJobConsumer | object => {
      const url = backgroundEnabled(configuration, connections);
      return url === undefined
        ? {}
        : new BullmqSpeakingGradingJobConsumer(
            url,
            async (input) => processor.execute(input),
            { concurrency: SPEAKING_GRADING_JOB_CONCURRENCY },
          );
    },
  },
];
