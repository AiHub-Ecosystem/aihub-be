import type { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import { GatewayModule } from '@/modules/gateway/gateway.module';
import { SuccessEnvelopeInterceptor } from '@/modules/gateway/graded-request/presentation/success-envelope.interceptor';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineEnginePort,
} from '@/modules/gateway/public/graded-pipeline';
import { IdempotencyModule } from '@/modules/idempotency/idempotency.module';
import { IdentityModule } from '@/modules/identity/identity.module';
import {
  REQUEST_ENVIRONMENT_CONFIG,
  type RequestEnvironmentConfig,
} from '@/modules/identity/shared/application/request-environment-config.port';
import { MeteringModule } from '@/modules/metering/metering.module';
import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { SEAWEEDFS_S3_CLIENT } from '@/modules/secrets/application/seaweedfs-s3-client.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import {
  SpeakingAudioCleanupSource,
  SpeakingAudioCoreRepositoryAdapter,
} from '@/modules/speaking/audio/application/speaking-audio-upload-session.adapters';
import {
  organizationOf,
  speakingAudioUploadSessionPolicy,
} from '@/modules/speaking/audio/application/speaking-audio-upload-session.policy';
import { SpeakingAudioCoreStorageAdapter } from '@/modules/speaking/audio/application/speaking-audio-upload-storage-adapter';
import {
  SPEAKING_AUDIO_ASSET_STORAGE,
  SPEAKING_AUDIO_UPLOAD_CLOCK,
  SPEAKING_AUDIO_UPLOAD_REPOSITORY,
  SPEAKING_AUDIO_UPLOAD_SERVICE,
  type SpeakingAudioAssetStoragePort,
  type SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { SpeakingAudioUploadService } from '@/modules/speaking/audio/application/speaking-audio-upload.service';
import {
  DELETION_CEILING,
  SpeakingAudioUploadSweep,
} from '@/modules/speaking/audio/application/speaking-audio-upload.sweep';
import { SpeakingRecordingAccess } from '@/modules/speaking/audio/application/speaking-recording-access';
import {
  SPEAKING_AUDIO_ORPHAN_GRACE_MS,
  type SpeakingAudioContentType,
  type SpeakingAudioEnvironment,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { PostgresSpeakingAudioUploadRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-upload.repository';
import { S3SpeakingAudioAssetStorage } from '@/modules/speaking/audio/infrastructure/s3-speaking-audio-asset.storage';
import { SpeakingAudioUploadController } from '@/modules/speaking/audio/presentation/speaking-audio-upload.controller';
import { SPEAKING_GRADING_JOB_PROVIDERS } from '@/modules/speaking/grading-jobs/infrastructure/speaking-grading-job.providers';
import { SpeakingGradingJobsController } from '@/modules/speaking/grading-jobs/presentation/speaking-grading-jobs.controller';
import { SPEAKING_AUDIO_URL_REJECTION_RECORDER } from '@/modules/speaking/grading/application/speaking-audio-url-rejection-recorder.port';
import { SPEAKING_MULTIPART_PARSER } from '@/modules/speaking/grading/application/speaking-multipart-parser.port';
import {
  InFlightCeiling,
  SPEAKING_UPLOADS_IN_FLIGHT_MAX,
  SPEAKING_UPLOAD_CEILING,
} from '@/modules/speaking/grading/application/speaking-upload-ceiling';
import {
  SPEAKING_V2_RESULT_OWNERSHIP,
  type SpeakingV2ResultOwnershipPort,
} from '@/modules/speaking/grading/application/speaking-v2-result-ownership.port';
import { SpeakingV2WorkflowEngine } from '@/modules/speaking/grading/application/speaking-v2-workflow-engine';
import { PostgresSpeakingV2ResultOwnershipRepository } from '@/modules/speaking/grading/infrastructure/postgres-speaking-v2-result-ownership.repository';
import { recordSpeakingAudioUrlRejection } from '@/modules/speaking/grading/infrastructure/speaking-audio-url-rejection-metric';
import { SpeakingGradingController } from '@/modules/speaking/grading/presentation/speaking-grading.controller';
import { SpeakingV2Controller } from '@/modules/speaking/grading/presentation/speaking-v2.controller';
import { SPEAKING_AUDIO_STORAGE } from '@/modules/speaking/questions/application/speaking-audio-storage.port';
import { S3SpeakingAudioStorage } from '@/modules/speaking/questions/infrastructure/s3-speaking-audio.storage';
import { SpeakingQuestionsController } from '@/modules/speaking/questions/presentation/speaking-questions.controller';
import {
  UPLOAD_SESSION_SERVICE,
  UPLOAD_SESSION_SWEEP,
  UploadSessionService,
  type UploadSessionServicePort,
  UploadSessionSweep,
} from '@/modules/uploads/public';
import { FastifySpeakingMultipartParser } from './public/fastify-speaking-multipart.parser';
import { EraseSpeakingGradingJobs } from './public/speaking-grading-job-erasure';
import { EraseSpeakingResultOwnership } from './public/speaking-result-ownership-erasure';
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
    {
      provide: REQUEST_ENVIRONMENT_CONFIG,
      inject: [appConfig.KEY],
      useFactory: (
        configuration: ConfigType<typeof appConfig>,
      ): RequestEnvironmentConfig => configuration,
    },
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
          undefined,
          async (intent) =>
            repository.markStagingCleanupPending?.({
              assetId: intent.assetId,
              organizationId: organizationOf(intent),
              environment: intent.environment,
            }),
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
          new SpeakingAudioCleanupSource(repository),
          new SpeakingAudioCoreStorageAdapter(storage),
          { orphanGraceMs: SPEAKING_AUDIO_ORPHAN_GRACE_MS },
          DELETION_CEILING,
          2,
        );
      },
    },
    {
      provide: SpeakingAudioUploadSweep,
      inject: [
        UPLOAD_SESSION_SWEEP,
        SPEAKING_AUDIO_UPLOAD_REPOSITORY,
        SPEAKING_AUDIO_ASSET_STORAGE,
      ],
      useFactory: (
        core: UploadSessionSweep,
        repository: SpeakingAudioUploadRepositoryPort,
        storage: SpeakingAudioAssetStoragePort,
      ) => new SpeakingAudioUploadSweep(core, { repository, storage }),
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
