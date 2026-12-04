import type { S3Client } from '@aws-sdk/client-s3';
import { Module, type Provider } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { internalError } from '@/common/errors/app-error';
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import { GatewayModule } from '@/modules/gateway/gateway.module';
import { SuccessEnvelopeInterceptor } from '@/modules/gateway/presentation/success-envelope.interceptor';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineEnginePort,
  OPERATION_SUSPENSION,
  OPERATION_SUSPENSION_REFUSAL_RECORDER,
  type OperationSuspensionPort,
  type OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/public/graded-pipeline';
import { IdempotencyModule } from '@/modules/idempotency/idempotency.module';
import { IdentityModule } from '@/modules/identity/identity.module';
import { MeteringModule } from '@/modules/metering/metering.module';
import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { SEAWEEDFS_S3_CLIENT } from '@/modules/secrets/application/seaweedfs-s3-client.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import {
  UPLOAD_SESSION_SERVICE,
  UPLOAD_SESSION_SWEEP,
  UploadSessionService,
  type UploadSessionServicePort,
  UploadSessionSweep,
} from '@/modules/uploads/public';
import { SPEAKING_AUDIO_STORAGE } from './application/audio/speaking-audio-storage.port';
import {
  SpeakingAudioCoreRepositoryAdapter,
  SpeakingAudioCoreStorageAdapter,
} from './application/audio/speaking-audio-upload-session.adapters';
import { speakingAudioUploadSessionPolicy } from './application/audio/speaking-audio-upload-session.policy';
import {
  SPEAKING_AUDIO_ASSET_STORAGE,
  SPEAKING_AUDIO_UPLOAD_CLOCK,
  SPEAKING_AUDIO_UPLOAD_REPOSITORY,
  SPEAKING_AUDIO_UPLOAD_SERVICE,
  type SpeakingAudioAssetStoragePort,
  type SpeakingAudioUploadRepositoryPort,
} from './application/audio/speaking-audio-upload.port';
import { SpeakingAudioUploadService } from './application/audio/speaking-audio-upload.service';
import {
  DELETION_CEILING,
  SpeakingAudioUploadSweep,
} from './application/audio/speaking-audio-upload.sweep';
import { SPEAKING_AUDIO_URL_REJECTION_RECORDER } from './application/audio/speaking-audio-url-rejection-recorder.port';
import { SPEAKING_MULTIPART_PARSER } from './application/audio/speaking-multipart-parser.port';
import { SpeakingRecordingAccess } from './application/audio/speaking-recording-access';
import {
  InFlightCeiling,
  SPEAKING_UPLOADS_IN_FLIGHT_MAX,
  SPEAKING_UPLOAD_CEILING,
} from './application/speaking-upload-ceiling';
import {
  SPEAKING_V2_RESULT_OWNERSHIP,
  type SpeakingV2ResultOwnershipPort,
} from './application/speaking-v2-result-ownership.port';
import { SpeakingV2WorkflowEngine } from './application/speaking-v2-workflow-engine';
import {
  SPEAKING_AUDIO_ORPHAN_GRACE_MS,
  type SpeakingAudioContentType,
  type SpeakingAudioEnvironment,
} from './domain/speaking-audio-asset';
import { PostgresSpeakingAudioUploadRepository } from './infrastructure/postgres-speaking-audio-upload.repository';
import { PostgresSpeakingV2ResultOwnershipRepository } from './infrastructure/postgres-speaking-v2-result-ownership.repository';
import { S3SpeakingAudioAssetStorage } from './infrastructure/s3-speaking-audio-asset.storage';
import { S3SpeakingAudioStorage } from './infrastructure/s3-speaking-audio.storage';
import { recordSpeakingAudioUrlRejection } from './infrastructure/speaking-audio-url-rejection-metric';
import { SpeakingAudioUploadController } from './presentation/speaking-audio-upload.controller';
import { SpeakingGradingJobsController } from './presentation/speaking-grading-jobs.controller';
import { SpeakingGradingController } from './presentation/speaking-grading.controller';
import { SpeakingQuestionsController } from './presentation/speaking-questions.controller';
import { SpeakingV2Controller } from './presentation/speaking-v2.controller';
import { FastifySpeakingMultipartParser } from './public/fastify-speaking-multipart.parser';

import {
  GRADED_ADMISSION,
  type GradedAdmissionPort,
} from '@/modules/gateway/application/graded-admission.port';
import {
  SANDBOX_DISPATCH_BUDGET,
  type SandboxDispatchBudgetPort,
} from '@/modules/gateway/application/sandbox-dispatch-budget.port';
import {
  OUTSTANDING_QUOTA_RESERVATIONS,
  type OutstandingQuotaReservationRegistry,
} from '@/modules/gateway/public/outstanding-quota-reservations';
import {
  RELEASE_SANDBOX_DISPATCH_RESERVATIONS,
  type ReleaseSandboxDispatchReservationsPort,
} from '@/modules/gateway/public/sandbox-dispatch-budget';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';

import { GetSpeakingGradingJob } from './application/grading-jobs/get-speaking-grading-job';
import { ProcessSpeakingGradingJob } from './application/grading-jobs/process-speaking-grading-job';
import {
  type RecordSpeakingGradingJobOutcome,
  SPEAKING_GRADING_JOB_METRICS_RECORDER,
  SPEAKING_GRADING_JOB_OUTCOME_RECORDER,
  SPEAKING_GRADING_JOB_QUEUE,
  SPEAKING_GRADING_JOB_REPOSITORY,
  type SpeakingGradingJobMetricsPort,
  type SpeakingGradingJobQueuePort,
  type SpeakingGradingJobRepositoryPort,
} from './application/grading-jobs/speaking-grading-job.port';
import { SpeakingGradingJobSweep } from './application/grading-jobs/speaking-grading-job.sweep';
import { SubmitSpeakingGradingJob } from './application/grading-jobs/submit-speaking-grading-job';
import { BullmqSpeakingGradingJobConsumer } from './infrastructure/grading-jobs/bullmq-speaking-grading-job.consumer';
import { BullmqSpeakingGradingJobQueue } from './infrastructure/grading-jobs/bullmq-speaking-grading-job.queue';
import { PostgresSpeakingGradingJobRepository } from './infrastructure/grading-jobs/postgres-speaking-grading-job.repository';
import {
  SpeakingGradingJobQueueAgeRegistrar,
  recordSpeakingGradingJobMetrics,
  recordSpeakingGradingJobOutcome,
} from './infrastructure/grading-jobs/speaking-grading-job-metrics';
import { SpeakingGradingJobSweepScheduler } from './infrastructure/grading-jobs/speaking-grading-job-sweep-scheduler';
import { SpeakingQuotaReservationRegistration } from './infrastructure/grading-jobs/speaking-quota-reservation-registration';
import { EraseSpeakingGradingJobs } from './public/speaking-grading-job-erasure';
import { EraseSpeakingResultOwnership } from './public/speaking-result-ownership-erasure';
import { speakingGradingJobWorkerProvider } from './speaking-grading-job-worker.provider';

/**
 * Jobs a worker grades at once in this process, per Environment queue. The
 * Organization's Concurrency permit still bounds each Organization.
 * ponytail: fixed per process; make it configuration when worker load is measured.
 */
const SPEAKING_GRADING_JOB_CONCURRENCY = 4;

/** Without Redis the queue refuses; submit still answers 202 and the sweep re-enqueues later. */
const UNAVAILABLE_QUEUE: SpeakingGradingJobQueuePort = {
  enqueue: () =>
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
const SPEAKING_GRADING_JOB_PROVIDERS: Provider[] = [
  {
    provide: SPEAKING_GRADING_JOB_REPOSITORY,
    inject: [RUNTIME_PRISMA_CLIENT, RELEASE_SANDBOX_DISPATCH_RESERVATIONS],
    useFactory: (
      runtime: PrismaClientHolder,
      releaseSandboxDispatchReservations: ReleaseSandboxDispatchReservationsPort,
    ): SpeakingGradingJobRepositoryPort =>
      new PostgresSpeakingGradingJobRepository(
        runtime.prisma,
        releaseSandboxDispatchReservations,
      ),
  },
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
            (input) => processor.execute(input),
            { concurrency: SPEAKING_GRADING_JOB_CONCURRENCY },
          );
    },
  },
];

// Grading for Speaking goes through the same shared
// `GradingOrchestratorPort`/`GRADING_ORCHESTRATOR` declared and bound by the
// Gateway module. This module's `infrastructure/` layer is only multipart
// parsing and Audio asset storage; no Speaking-local grading adapter exists
// — per-operation adapters live in `src/downstream/speaking/` by source
// boundary (AGENTS.md, "Source boundaries").
@Module({
  imports: [
    RuntimeConfigurationModule,
    GatewayModule,
    IdempotencyModule,
    IdentityModule,
    MeteringModule,
    PersistenceModule,
    SecretsModule,
  ],
  controllers: [
    SpeakingGradingController,
    SpeakingV2Controller,
    SpeakingQuestionsController,
    SpeakingAudioUploadController,
    SpeakingGradingJobsController,
  ],
  providers: [
    ...SPEAKING_GRADING_JOB_PROVIDERS,
    {
      provide: SPEAKING_V2_RESULT_OWNERSHIP,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): SpeakingV2ResultOwnershipPort =>
        new PostgresSpeakingV2ResultOwnershipRepository(runtime.prisma),
    },
    {
      provide: SpeakingV2WorkflowEngine,
      inject: [
        GRADED_PIPELINE_ENGINE,
        SPEAKING_UPLOAD_CEILING,
        SPEAKING_V2_RESULT_OWNERSHIP,
      ],
      useFactory: (
        gradedPipeline: GradedPipelineEnginePort,
        uploadCeiling: InFlightCeiling,
        resultOwnership: SpeakingV2ResultOwnershipPort,
      ): SpeakingV2WorkflowEngine =>
        new SpeakingV2WorkflowEngine(
          gradedPipeline,
          uploadCeiling,
          resultOwnership,
        ),
    },
    {
      provide: SPEAKING_AUDIO_UPLOAD_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): SpeakingAudioUploadRepositoryPort =>
        new PostgresSpeakingAudioUploadRepository(runtime.prisma),
    },
    {
      provide: SPEAKING_AUDIO_ASSET_STORAGE,
      inject: [SEAWEEDFS_S3_CLIENT, appConfig.KEY],
      useFactory: (
        client: S3Client | undefined,
        configuration: ConfigType<typeof appConfig>,
      ): SpeakingAudioAssetStoragePort => {
        const bucket = configuration.SEAWEEDFS_AUDIO_ASSET_BUCKET;
        return new S3SpeakingAudioAssetStorage(
          client,
          configuration.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox'
            ? bucket === undefined
              ? {}
              : { sandboxBucket: bucket }
            : bucket === undefined
              ? {}
              : { productionBucket: bucket },
        );
      },
    },
    {
      provide: SPEAKING_AUDIO_UPLOAD_CLOCK,
      useValue: () => new Date(),
    },
    {
      provide: UPLOAD_SESSION_SERVICE,
      inject: [
        SPEAKING_AUDIO_UPLOAD_REPOSITORY,
        SPEAKING_AUDIO_ASSET_STORAGE,
        SPEAKING_AUDIO_UPLOAD_CLOCK,
      ],
      useFactory: (
        repository: SpeakingAudioUploadRepositoryPort,
        storage: SpeakingAudioAssetStoragePort,
        clock: () => Date,
      ) => {
        const policy = speakingAudioUploadSessionPolicy();
        return new UploadSessionService(
          new SpeakingAudioCoreRepositoryAdapter(repository, clock),
          new SpeakingAudioCoreStorageAdapter(storage),
          policy,
          prefixedIdGenerator('aud_'),
          clock,
        );
      },
    },
    {
      provide: SPEAKING_AUDIO_UPLOAD_SERVICE,
      inject: [UPLOAD_SESSION_SERVICE],
      useFactory: (
        core: UploadSessionServicePort<
          SpeakingAudioContentType,
          SpeakingAudioEnvironment
        >,
      ) => new SpeakingAudioUploadService(core),
    },
    {
      provide: SpeakingRecordingAccess,
      inject: [
        SPEAKING_AUDIO_UPLOAD_REPOSITORY,
        SPEAKING_AUDIO_UPLOAD_CLOCK,
        SPEAKING_AUDIO_ASSET_STORAGE,
      ],
      useFactory: (
        repository: SpeakingAudioUploadRepositoryPort,
        clock: () => Date,
        storage: SpeakingAudioAssetStoragePort,
      ) => new SpeakingRecordingAccess(repository, clock, storage),
    },
    {
      provide: UPLOAD_SESSION_SWEEP,
      inject: [SPEAKING_AUDIO_UPLOAD_REPOSITORY, SPEAKING_AUDIO_ASSET_STORAGE],
      useFactory: (
        repository: SpeakingAudioUploadRepositoryPort,
        storage: SpeakingAudioAssetStoragePort,
      ) => {
        return new UploadSessionSweep(
          new SpeakingAudioCoreRepositoryAdapter(repository),
          new SpeakingAudioCoreStorageAdapter(storage),
          { orphanGraceMs: SPEAKING_AUDIO_ORPHAN_GRACE_MS },
          DELETION_CEILING,
          2,
        );
      },
    },
    {
      provide: SpeakingAudioUploadSweep,
      inject: [UPLOAD_SESSION_SWEEP],
      useFactory: (core: UploadSessionSweep) =>
        new SpeakingAudioUploadSweep(core),
    },
    SuccessEnvelopeInterceptor,
    {
      provide: SPEAKING_AUDIO_STORAGE,
      useFactory: (
        client: S3Client | undefined,
        configuration: ConfigType<typeof appConfig>,
      ): S3SpeakingAudioStorage =>
        new S3SpeakingAudioStorage(client, {
          bucket: configuration.SEAWEEDFS_BUCKET,
        }),
      inject: [SEAWEEDFS_S3_CLIENT, appConfig.KEY],
    },
    {
      provide: SPEAKING_MULTIPART_PARSER,
      useClass: FastifySpeakingMultipartParser,
    },
    {
      provide: SPEAKING_AUDIO_URL_REJECTION_RECORDER,
      useValue: { record: recordSpeakingAudioUrlRejection },
    },
    {
      provide: SPEAKING_UPLOAD_CEILING,
      useValue: new InFlightCeiling(SPEAKING_UPLOADS_IN_FLIGHT_MAX),
    },
  ],
  exports: [
    SpeakingAudioUploadSweep,
    EraseSpeakingGradingJobs,
    EraseSpeakingResultOwnership,
  ],
})
export class SpeakingModule {}
