import type { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import { GatewayModule } from '@/modules/gateway/gateway.module';
import { SuccessEnvelopeInterceptor } from '@/modules/gateway/graded-request/presentation/success-envelope.interceptor';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import { IdempotencyModule } from '@/modules/idempotency/idempotency.module';
import { IdentityModule } from '@/modules/identity/identity.module';
import {
  ORGANIZATION_AUDIT_RECORDER,
  type OrganizationAuditRecorderPort,
} from '@/modules/identity/public/organization-audit';
import {
  REQUEST_ENVIRONMENT_CONFIG,
  type RequestEnvironmentConfig,
} from '@/modules/identity/shared/application/request-environment-config.port';
import { MeteringModule } from '@/modules/metering/metering.module';
import {
  CONTROL_PLANE_PRISMA_CLIENT,
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { PrivacyModule } from '@/modules/privacy/privacy.module';
import { SEAWEEDFS_S3_CLIENT } from '@/modules/secrets/application/seaweedfs-s3-client.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import {
  UPLOAD_SESSION_SERVICE,
  UPLOAD_SESSION_SWEEP,
  UploadSessionService,
  type UploadSessionServicePort,
  UploadSessionSweep,
} from '@/modules/uploads/public';
import { UploadsModule } from '@/modules/uploads/uploads.module';
import { EraseWritingChartUploads } from './chart-uploads/application/lifecycle/erase-writing-chart-uploads';
import { WritingChartCleanupSource } from './chart-uploads/application/lifecycle/writing-chart-upload.cleanup';
import { WritingChartUploadSweep } from './chart-uploads/application/lifecycle/writing-chart-upload.sweep';
import {
  writingChartUploadSessionPolicy,
  writingChartUploadVerification,
} from './chart-uploads/application/upload/writing-chart-upload-session.policy';
import { WRITING_CHART_ORPHAN_GRACE_MS } from './chart-uploads/application/upload/writing-chart-upload.policy';
import {
  WRITING_CHART_UPLOAD_CLOCK,
  WRITING_CHART_UPLOAD_REPOSITORY,
  WRITING_CHART_UPLOAD_SERVICE,
  WRITING_CHART_UPLOAD_STORAGE,
  type WritingChartUploadRepositoryPort,
  type WritingChartUploadStoragePort,
} from './chart-uploads/application/upload/writing-chart-upload.port';
import { WritingChartUploadService } from './chart-uploads/application/upload/writing-chart-upload.service';
import {
  type WritingChartAsset,
  type WritingChartContentType,
  type WritingChartEnvironment,
} from './chart-uploads/domain/writing-chart-upload';
import { PostgresWritingChartRevocationCheck } from './chart-uploads/infrastructure/postgres-writing-chart-revocation-check';
import { PostgresWritingChartUploadRepository } from './chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { S3WritingChartImageReader } from './chart-uploads/infrastructure/s3-writing-chart-image.reader';
import { S3WritingChartUploadStorage } from './chart-uploads/infrastructure/s3-writing-chart-upload.storage';
import { WritingChartUploadController } from './chart-uploads/presentation/writing-chart-upload.controller';
import { WritingEmbedChartImage } from './grading/application/embed-session/writing-embed-chart-image';
import {
  WRITING_EMBED_GRADE_RESERVATION_REPOSITORY,
  type WritingEmbedGradeReservationRepositoryPort,
} from './grading/application/embed-session/writing-embed-grade-reservation.port';
import {
  WRITING_EMBED_CHART_IMAGE_STORAGE,
  WRITING_EMBED_CHART_REVOCATION,
  type WritingEmbedChartImageStoragePort,
  type WritingEmbedChartRevocationPort,
} from './grading/application/embed-session/writing-embed-image.port';
import { WritingEmbedSessionGrades } from './grading/application/embed-session/writing-embed-session-grades';
import {
  WRITING_EMBED_SESSION_REPOSITORY,
  type WritingEmbedSessionRepositoryPort,
} from './grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from './grading/application/embed-session/writing-embed-sessions';
import { EraseWritingPracticeExercises } from './grading/application/lifecycle/erase-writing-practice-exercises';
import { ListWritingPracticeAttempts } from './grading/application/list-writing-practice-attempts';
import { RecordWritingPracticeGrade } from './grading/application/record-writing-practice-grade';
import {
  WRITING_EMBED_BUNDLE_STORAGE,
  type WritingEmbedBundleStoragePort,
} from './grading/application/writing-embed-bundle.port';
import {
  WRITING_EMBED_CONFIG_REPOSITORY,
  type WritingEmbedConfigRepositoryPort,
} from './grading/application/writing-embed-config.port';
import { WritingPracticeAttemptRecorder } from './grading/application/writing-practice-attempt-recorder';
import {
  WRITING_PRACTICE_ATTEMPT_REPOSITORY,
  type WritingPracticeAttemptRepositoryPort,
} from './grading/application/writing-practice-attempt.port';
import {
  WRITING_PRACTICE_EXERCISE_REPOSITORY,
  type WritingPracticeExerciseRepositoryPort,
} from './grading/application/writing-practice-exercise.port';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  WritingPracticeExerciseSnapshots,
} from './grading/application/writing-practice-exercise.service';
import {
  WRITING_PRACTICE_GRADE_REPOSITORY,
  type WritingPracticeGradeRepositoryPort,
} from './grading/application/writing-practice-grade.port';
import { PostgresWritingEmbedConfigRepository } from './grading/infrastructure/postgres-writing-embed-config.repository';
import { PostgresWritingEmbedGradeReservationRepository } from './grading/infrastructure/postgres-writing-embed-grade-reservation.repository';
import { PostgresWritingEmbedSessionRepository } from './grading/infrastructure/postgres-writing-embed-session.repository';
import { PostgresWritingPracticeAttemptRepository } from './grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeExerciseRepository } from './grading/infrastructure/postgres-writing-practice-exercise.repository';
import { PostgresWritingPracticeGradeRepository } from './grading/infrastructure/postgres-writing-practice-grade.repository';
import { S3WritingEmbedBundleStorage } from './grading/infrastructure/s3-writing-embed-bundle.storage';
import { CreateWritingEmbedSessionController } from './grading/presentation/create-writing-embed-session.controller';
import { WritingEmbedSessionGradeController } from './grading/presentation/embed-session/writing-embed-session-grade.controller';
import { WritingEmbedSessionImageController } from './grading/presentation/embed-session/writing-embed-session-image.controller';
import { WritingEmbedSessionController } from './grading/presentation/writing-embed-session.controller';
import { WritingEmbedSessionGuard } from './grading/presentation/writing-embed-session.guard';
import { WritingEmbedController } from './grading/presentation/writing-embed.controller';
import { WritingExerciseController } from './grading/presentation/writing-exercise.controller';
import { WritingGradingController } from './grading/presentation/writing-grading.controller';
import { WritingPracticeExerciseController } from './grading/presentation/writing-practice-exercise.controller';
import { WritingV2GradingController } from './grading/presentation/writing-v2-grading.controller';

@Module({
  imports: [
    RuntimeConfigurationModule,
    GatewayModule,
    IdentityModule,
    IdempotencyModule,
    MeteringModule,
    PersistenceModule,
    PrivacyModule,
    SecretsModule,
    UploadsModule,
  ],
  controllers: [
    WritingGradingController,
    WritingV2GradingController,
    WritingExerciseController,
    WritingPracticeExerciseController,
    WritingEmbedController,
    CreateWritingEmbedSessionController,
    WritingEmbedSessionController,
    WritingEmbedSessionGradeController,
    WritingEmbedSessionImageController,
    WritingChartUploadController,
  ],
  providers: [
    {
      provide: REQUEST_ENVIRONMENT_CONFIG,
      inject: [appConfig.KEY],
      useFactory: (
        configuration: ConfigType<typeof appConfig>,
      ): RequestEnvironmentConfig => configuration,
    },
    SuccessEnvelopeInterceptor,
    {
      provide: WRITING_PRACTICE_EXERCISE_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): WritingPracticeExerciseRepositoryPort =>
        new PostgresWritingPracticeExerciseRepository(runtime.prisma),
    },
    {
      provide: WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
      inject: [WRITING_PRACTICE_EXERCISE_REPOSITORY],
      useFactory: (repository: WritingPracticeExerciseRepositoryPort) =>
        new WritingPracticeExerciseSnapshots(repository),
    },
    {
      provide: WRITING_EMBED_SESSION_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): WritingEmbedSessionRepositoryPort =>
        new PostgresWritingEmbedSessionRepository(runtime.prisma),
    },
    {
      provide: WritingEmbedSessions,
      inject: [
        WRITING_EMBED_CONFIG_REPOSITORY,
        WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
        WRITING_EMBED_SESSION_REPOSITORY,
        WRITING_PRACTICE_ATTEMPT_REPOSITORY,
        appConfig.KEY,
        WritingPracticeAttemptRecorder,
      ],
      useFactory: (
        configs: WritingEmbedConfigRepositoryPort,
        snapshots: WritingPracticeExerciseSnapshots,
        sessions: WritingEmbedSessionRepositoryPort,
        attempts: WritingPracticeAttemptRepositoryPort,
        configuration: ConfigType<typeof appConfig>,
        attemptRecorder: WritingPracticeAttemptRecorder,
      ) =>
        new WritingEmbedSessions(
          configs,
          snapshots,
          sessions,
          attempts,
          {
            enabled: configuration.AIHUB_WRITING_EMBED_SESSIONS_ENABLED,
          },
          attemptRecorder,
        ),
    },
    {
      provide: WRITING_EMBED_GRADE_RESERVATION_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): WritingEmbedGradeReservationRepositoryPort =>
        new PostgresWritingEmbedGradeReservationRepository(runtime.prisma),
    },
    {
      provide: WritingEmbedSessionGrades,
      inject: [
        WritingEmbedSessions,
        RecordWritingPracticeGrade,
        WRITING_EMBED_GRADE_RESERVATION_REPOSITORY,
      ],
      useFactory: (
        sessions: WritingEmbedSessions,
        practiceGradeRecords: RecordWritingPracticeGrade,
        reservations: WritingEmbedGradeReservationRepositoryPort,
      ) =>
        new WritingEmbedSessionGrades(
          sessions,
          practiceGradeRecords,
          reservations,
        ),
    },
    WritingEmbedSessionGuard,
    {
      provide: WRITING_EMBED_CHART_IMAGE_STORAGE,
      inject: [SEAWEEDFS_S3_CLIENT, appConfig.KEY],
      useFactory: (
        client: S3Client | undefined,
        configuration: ConfigType<typeof appConfig>,
      ): WritingEmbedChartImageStoragePort =>
        new S3WritingChartImageReader(client, {
          environment:
            configuration.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox'
              ? 'sandbox'
              : 'production',
          ...(configuration.SEAWEEDFS_CHART_PUBLIC_BUCKET === undefined
            ? {}
            : { publicBucket: configuration.SEAWEEDFS_CHART_PUBLIC_BUCKET }),
          ...(configuration.AIHUB_CHART_PUBLIC_BASE_URL === undefined
            ? {}
            : { publicBaseUrl: configuration.AIHUB_CHART_PUBLIC_BASE_URL }),
        }),
    },
    {
      provide: WRITING_EMBED_CHART_REVOCATION,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): WritingEmbedChartRevocationPort =>
        new PostgresWritingChartRevocationCheck(runtime.prisma),
    },
    {
      provide: WritingEmbedChartImage,
      inject: [
        WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
        WRITING_EMBED_CHART_IMAGE_STORAGE,
        WRITING_EMBED_CHART_REVOCATION,
      ],
      useFactory: (
        snapshots: WritingPracticeExerciseSnapshots,
        storage: WritingEmbedChartImageStoragePort,
        revocations: WritingEmbedChartRevocationPort,
      ) => new WritingEmbedChartImage(snapshots, storage, revocations),
    },
    {
      provide: EraseWritingPracticeExercises,
      inject: [WRITING_PRACTICE_EXERCISE_REPOSITORY],
      useFactory: (repository: WritingPracticeExerciseRepositoryPort) =>
        new EraseWritingPracticeExercises(repository),
    },
    {
      provide: WRITING_PRACTICE_ATTEMPT_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): WritingPracticeAttemptRepositoryPort =>
        new PostgresWritingPracticeAttemptRepository(runtime.prisma),
    },
    {
      provide: WRITING_PRACTICE_GRADE_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): WritingPracticeGradeRepositoryPort =>
        new PostgresWritingPracticeGradeRepository(runtime.prisma),
    },
    {
      provide: RecordWritingPracticeGrade,
      inject: [
        WRITING_PRACTICE_GRADE_REPOSITORY,
        WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
      ],
      useFactory: (
        grades: WritingPracticeGradeRepositoryPort,
        snapshots: WritingPracticeExerciseSnapshots,
      ): RecordWritingPracticeGrade =>
        new RecordWritingPracticeGrade(grades, snapshots),
    },
    {
      provide: WRITING_EMBED_CONFIG_REPOSITORY,
      inject: [
        CONTROL_PLANE_PRISMA_CLIENT,
        CONTROL_PLANE_READ_PRISMA_CLIENT,
        ORGANIZATION_AUDIT_RECORDER,
      ],
      useFactory: (
        controlPlane: PrismaClientHolder,
        controlPlaneRead: PrismaClientHolder,
        auditRecorder: OrganizationAuditRecorderPort,
      ): WritingEmbedConfigRepositoryPort =>
        new PostgresWritingEmbedConfigRepository(
          controlPlane.prisma,
          controlPlaneRead.prisma,
          auditRecorder,
        ),
    },
    {
      provide: WRITING_EMBED_BUNDLE_STORAGE,
      inject: [SEAWEEDFS_S3_CLIENT, appConfig.KEY],
      useFactory: (
        client: S3Client | undefined,
        configuration: ConfigType<typeof appConfig>,
      ): WritingEmbedBundleStoragePort =>
        new S3WritingEmbedBundleStorage(
          client,
          configuration.SEAWEEDFS_WRITING_EMBED_BUCKET,
          configuration.AIHUB_WRITING_EMBED_BUNDLE_VERSION,
        ),
    },
    {
      provide: WritingPracticeAttemptRecorder,
      inject: [
        IDEMPOTENCY_SERVICE,
        WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
        WRITING_PRACTICE_ATTEMPT_REPOSITORY,
        WRITING_PRACTICE_GRADE_REPOSITORY,
      ],
      useFactory: (
        idempotency: IdempotencyServicePort,
        snapshots: WritingPracticeExerciseSnapshots,
        attempts: WritingPracticeAttemptRepositoryPort,
        grades: WritingPracticeGradeRepositoryPort,
      ) =>
        new WritingPracticeAttemptRecorder(
          idempotency,
          snapshots,
          attempts,
          grades,
        ),
    },
    {
      provide: ListWritingPracticeAttempts,
      inject: [
        WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
        WRITING_PRACTICE_ATTEMPT_REPOSITORY,
      ],
      useFactory: (
        snapshots: WritingPracticeExerciseSnapshots,
        attempts: WritingPracticeAttemptRepositoryPort,
      ) => new ListWritingPracticeAttempts(snapshots, attempts),
    },
    {
      provide: WRITING_CHART_UPLOAD_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): WritingChartUploadRepositoryPort =>
        new PostgresWritingChartUploadRepository(runtime.prisma),
    },
    {
      provide: WRITING_CHART_UPLOAD_STORAGE,
      inject: [SEAWEEDFS_S3_CLIENT, appConfig.KEY],
      useFactory: (
        client: S3Client | undefined,
        configuration: ConfigType<typeof appConfig>,
      ): WritingChartUploadStoragePort =>
        new S3WritingChartUploadStorage(client, {
          environment:
            configuration.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox'
              ? 'sandbox'
              : 'production',
          ...(configuration.SEAWEEDFS_CHART_STAGING_BUCKET === undefined
            ? {}
            : { stagingBucket: configuration.SEAWEEDFS_CHART_STAGING_BUCKET }),
          ...(configuration.SEAWEEDFS_CHART_PUBLIC_BUCKET === undefined
            ? {}
            : { publicBucket: configuration.SEAWEEDFS_CHART_PUBLIC_BUCKET }),
          ...(configuration.AIHUB_CHART_PUBLIC_BASE_URL === undefined
            ? {}
            : { publicBaseUrl: configuration.AIHUB_CHART_PUBLIC_BASE_URL }),
        }),
    },
    {
      provide: WRITING_CHART_UPLOAD_CLOCK,
      useValue: () => new Date(),
    },
    {
      provide: UPLOAD_SESSION_SERVICE,
      inject: [
        WRITING_CHART_UPLOAD_REPOSITORY,
        WRITING_CHART_UPLOAD_STORAGE,
        WRITING_CHART_UPLOAD_CLOCK,
      ],
      useFactory: (
        repository: WritingChartUploadRepositoryPort,
        storage: WritingChartUploadStoragePort,
        clock: () => Date,
      ) =>
        new UploadSessionService(
          repository,
          storage,
          writingChartUploadSessionPolicy(),
          prefixedIdGenerator('chart_'),
          clock,
          writingChartUploadVerification(),
        ),
    },
    {
      provide: UPLOAD_SESSION_SWEEP,
      inject: [WRITING_CHART_UPLOAD_REPOSITORY, WRITING_CHART_UPLOAD_STORAGE],
      useFactory: (
        repository: WritingChartUploadRepositoryPort,
        storage: WritingChartUploadStoragePort,
      ) =>
        new UploadSessionSweep(
          new WritingChartCleanupSource(repository),
          storage,
          {
            orphanGraceMs: WRITING_CHART_ORPHAN_GRACE_MS,
          },
        ),
    },
    {
      provide: WRITING_CHART_UPLOAD_SERVICE,
      inject: [UPLOAD_SESSION_SERVICE],
      useFactory: (
        core: UploadSessionServicePort<
          WritingChartContentType,
          WritingChartEnvironment,
          WritingChartAsset
        >,
      ) => new WritingChartUploadService(core),
    },
    {
      provide: WritingChartUploadSweep,
      inject: [UPLOAD_SESSION_SWEEP],
      useFactory: (core: UploadSessionSweep) =>
        new WritingChartUploadSweep(core),
    },
    {
      provide: EraseWritingChartUploads,
      inject: [
        RUNTIME_PRISMA_CLIENT,
        WRITING_CHART_UPLOAD_STORAGE,
        WRITING_CHART_UPLOAD_CLOCK,
      ],
      useFactory: (
        runtime: PrismaClientHolder,
        storage: WritingChartUploadStoragePort,
        clock: () => Date,
      ) =>
        new EraseWritingChartUploads(
          new PostgresWritingChartUploadRepository(runtime.prisma),
          storage,
          async () => clock(),
        ),
    },
  ],
  exports: [
    WritingChartUploadSweep,
    EraseWritingChartUploads,
    EraseWritingPracticeExercises,
  ],
})
export class WritingModule {}
