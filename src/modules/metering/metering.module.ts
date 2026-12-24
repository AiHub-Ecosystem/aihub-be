import { randomUUID } from 'node:crypto';

import { Logger, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { initializeSentryUnexpectedFaultCapture } from '@/common/observability/errors/sentry-unexpected-fault-capture';
import {
  UNEXPECTED_FAULT_CAPTURE,
  type UnexpectedFaultCapturePort,
} from '@/common/observability/errors/unexpected-fault-capture.port';
import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import {
  PUBLIC_API_MAJOR_USAGE_BUFFER,
  PUBLIC_API_MAJOR_USAGE_REPOSITORY,
  PublicApiMajorUsageBuffer,
  type PublicApiMajorUsageRepositoryPort,
} from '@/modules/metering/public-api-usage/application/public-api-major-usage';
import { PublicApiMajorUsageFlusher } from '@/modules/metering/public-api-usage/application/public-api-major-usage-flusher';
import { PostgresPublicApiMajorUsageRepository } from '@/modules/metering/public-api-usage/infrastructure/postgres-public-api-major-usage.repository';
import { recordPublicApiMajorUsageDrop } from '@/modules/metering/public-api-usage/infrastructure/public-api-major-usage-drop-metric';
import { PublicApiMajorUsageScheduler } from '@/modules/metering/public-api-usage/infrastructure/public-api-major-usage.scheduler';
import {
  MONTHLY_BILLABLE_USAGE,
  type MonthlyBillableUsagePort,
} from '@/modules/metering/quota/application/monthly-billable-usage.port';
import {
  QUOTA_COUNTER,
  QUOTA_COUNTER_OVERWRITE,
  QUOTA_COUNTER_SEED,
  type QuotaCounterOverwritePort,
  type QuotaCounterPort,
} from '@/modules/metering/quota/application/quota-counter.port';
import { QuotaReconciliationService } from '@/modules/metering/quota/application/quota-reconciliation';
import { PostgresMonthlyBillableUsage } from '@/modules/metering/quota/infrastructure/postgres-monthly-billable-usage';
import { PostgresQuotaReconciliationRepository } from '@/modules/metering/quota/infrastructure/postgres-quota-reconciliation.repository';
import { QuotaReconciliationScheduler } from '@/modules/metering/quota/infrastructure/quota-reconciliation.scheduler';
import {
  REDIS_METERING_CLIENT,
  type RedisMeteringClient,
  createRedisMeteringClient,
} from '@/modules/metering/quota/infrastructure/redis-metering.client';
import { RedisQuotaCounter } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import { RedisQuotaReconciliationCounter } from '@/modules/metering/quota/infrastructure/redis-quota-reconciliation.counter';
import { RedisQuotaSeeder } from '@/modules/metering/quota/infrastructure/redis-quota-seed';
import { PostgresQuotaUnverifiedRepository } from '@/modules/metering/quota/infrastructure/unverified-usage/postgres-quota-unverified.repository';
import { QuotaUnverifiedMetricsRegistrar } from '@/modules/metering/quota/infrastructure/unverified-usage/quota-unverified-metrics.registrar';
import { HttpExceptionFilter } from '@/modules/metering/shared/presentation/http-exception.filter';
import { MeteringService } from '@/modules/metering/usage-recording/application/metering.service';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/usage-recording/application/ports/dispatch-attempt-record.port';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import {
  METERING_FAILURE_LOGGER,
  type MeteringFailureLoggerPort,
} from '@/modules/metering/usage-recording/application/ports/metering-logger.port';
import {
  METERING_TELEMETRY,
  type MeteringTelemetryPort,
} from '@/modules/metering/usage-recording/application/ports/metering-telemetry.port';
import {
  UNDELIVERED_RESPONSE_REPOSITORY,
  type UndeliveredResponseRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/undelivered-response-repository.port';
import {
  USAGE_REPOSITORY,
  type UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { UnmeteredResultRecoveryService } from '@/modules/metering/usage-recording/application/recovery/unmetered-result-recovery';
import { DispatchAttemptMetricsRegistrar } from '@/modules/metering/usage-recording/infrastructure/dispatch-attempt-metrics.registrar';
import { NestMeteringFailureLogger } from '@/modules/metering/usage-recording/infrastructure/nest-metering-failure.logger';
import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';
import { PostgresUndeliveredResponseRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-undelivered-response.repository';
import { PostgresUnmeteredResultRecoveryRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-unmetered-result-recovery.repository';
import { PostgresUsageRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage.repository';
import { PrometheusMeteringTelemetryAdapter } from '@/modules/metering/usage-recording/infrastructure/prometheus-metering-telemetry.adapter';
import { UnmeteredResultRecoveryMetricsRegistrar } from '@/modules/metering/usage-recording/infrastructure/unmetered-result-recovery-metrics.registrar';
import { UnmeteredResultRecoveryScheduler } from '@/modules/metering/usage-recording/infrastructure/unmetered-result-recovery.scheduler';
import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { PrivacyModule } from '@/modules/privacy/privacy.module';
import {
  END_USER_ERASURE_FENCE,
  type EndUserErasureFencePort,
} from '@/modules/privacy/public/end-user-erasure-fence';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';

@Module({
  imports: [
    RuntimeConfigurationModule,
    PersistenceModule,
    PrivacyModule,
    SecretsModule,
  ],
  providers: [
    {
      provide: REDIS_METERING_CLIENT,
      inject: [RUNTIME_CONNECTION_CONFIGURATION],
      useFactory: (
        configuration: RuntimeConnectionConfigurationPort,
      ): RedisMeteringClient | undefined =>
        createRedisMeteringClient(configuration.redisUrl ?? ''),
    },
    {
      provide: MONTHLY_BILLABLE_USAGE,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (runtime: PrismaClientHolder): MonthlyBillableUsagePort =>
        new PostgresMonthlyBillableUsage(runtime.prisma),
    },
    {
      provide: RedisQuotaSeeder,
      inject: [REDIS_METERING_CLIENT, MONTHLY_BILLABLE_USAGE],
      useFactory: (
        client: RedisMeteringClient | undefined,
        source: MonthlyBillableUsagePort,
      ): RedisQuotaSeeder | undefined =>
        client === undefined ? undefined : new RedisQuotaSeeder(client, source),
    },
    {
      provide: QUOTA_COUNTER_SEED,
      useExisting: RedisQuotaSeeder,
    },
    {
      provide: QUOTA_COUNTER,
      useFactory: (
        client: RedisMeteringClient | undefined,
        seeder: RedisQuotaSeeder | undefined,
      ): QuotaCounterPort =>
        new RedisQuotaCounter(client, undefined, undefined, seeder),
      inject: [REDIS_METERING_CLIENT, RedisQuotaSeeder],
    },
    {
      provide: QUOTA_COUNTER_OVERWRITE,
      inject: [REDIS_METERING_CLIENT],
      useFactory: (
        client: RedisMeteringClient | undefined,
      ): QuotaCounterOverwritePort =>
        new RedisQuotaReconciliationCounter(client),
    },
    {
      provide: USAGE_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (runtime: PrismaClientHolder): UsageRepositoryPort =>
        new PostgresUsageRepository(runtime.prisma),
    },
    {
      provide: UNDELIVERED_RESPONSE_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): UndeliveredResponseRepositoryPort =>
        new PostgresUndeliveredResponseRepository(runtime.prisma),
    },
    {
      provide: METERING_FAILURE_LOGGER,
      useClass: NestMeteringFailureLogger,
    },
    {
      provide: METERING_TELEMETRY,
      useClass: PrometheusMeteringTelemetryAdapter,
    },
    {
      provide: METERING_FINALIZER,
      useFactory: (
        repository: UsageRepositoryPort,
        logger: MeteringFailureLoggerPort,
        quotaCounter: QuotaCounterPort,
        telemetry: MeteringTelemetryPort,
        undeliveredRepository: UndeliveredResponseRepositoryPort,
      ): MeteringFinalizerPort =>
        new MeteringService(
          repository,
          logger,
          quotaCounter,
          undefined,
          telemetry,
          undeliveredRepository,
        ),
      inject: [
        USAGE_REPOSITORY,
        METERING_FAILURE_LOGGER,
        QUOTA_COUNTER,
        METERING_TELEMETRY,
        UNDELIVERED_RESPONSE_REPOSITORY,
      ],
    },
    {
      provide: PUBLIC_API_MAJOR_USAGE_BUFFER,
      useFactory: (): PublicApiMajorUsageBuffer =>
        new PublicApiMajorUsageBuffer(recordPublicApiMajorUsageDrop),
    },
    {
      provide: PUBLIC_API_MAJOR_USAGE_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): PublicApiMajorUsageRepositoryPort =>
        new PostgresPublicApiMajorUsageRepository(runtime.prisma),
    },
    {
      provide: QuotaReconciliationService,
      inject: [RUNTIME_PRISMA_CLIENT, QUOTA_COUNTER_OVERWRITE],
      useFactory: (
        runtime: PrismaClientHolder,
        counter: QuotaCounterOverwritePort,
      ): QuotaReconciliationService => {
        return new QuotaReconciliationService(
          new PostgresQuotaReconciliationRepository(runtime.prisma),
          counter,
        );
      },
    },
    {
      provide: QuotaReconciliationScheduler,
      inject: [QuotaReconciliationService, appConfig.KEY],
      useFactory: (
        reconciliation: QuotaReconciliationService,
        configuration: ConfigType<typeof appConfig>,
      ): QuotaReconciliationScheduler =>
        new QuotaReconciliationScheduler(
          reconciliation,
          configuration.AIHUB_QUOTA_SCRUBBER_INTERVAL_MS,
          configuration.AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_ABS,
          configuration.AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_PERCENT / 100,
          configuration.NODE_ENV !== 'test',
        ),
    },
    {
      provide: PublicApiMajorUsageScheduler,
      inject: [
        PUBLIC_API_MAJOR_USAGE_BUFFER,
        PUBLIC_API_MAJOR_USAGE_REPOSITORY,
        appConfig.KEY,
      ],
      useFactory: (
        buffer: PublicApiMajorUsageBuffer,
        repository: PublicApiMajorUsageRepositoryPort,
        configuration: ConfigType<typeof appConfig>,
      ): PublicApiMajorUsageScheduler =>
        new PublicApiMajorUsageScheduler(
          new PublicApiMajorUsageFlusher(
            buffer,
            repository,
            configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
            // Built before the HTTP server listens, so the process's coverage
            // starts no later than the first request it serves.
            { processId: randomUUID(), startedAt: new Date() },
            (event) => new Logger('PublicApiMajorUsage').warn({ event }),
          ),
          configuration.NODE_ENV !== 'test',
        ),
    },
    {
      provide: PostgresDispatchAttemptRepository,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): PostgresDispatchAttemptRepository =>
        new PostgresDispatchAttemptRepository(runtime.prisma),
    },
    {
      provide: DISPATCH_ATTEMPT_RECORD,
      useExisting: PostgresDispatchAttemptRepository,
    },
    DispatchAttemptMetricsRegistrar,
    {
      provide: PostgresQuotaUnverifiedRepository,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): PostgresQuotaUnverifiedRepository =>
        new PostgresQuotaUnverifiedRepository(runtime.prisma),
    },
    QuotaUnverifiedMetricsRegistrar,
    {
      provide: PostgresUnmeteredResultRecoveryRepository,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): PostgresUnmeteredResultRecoveryRepository =>
        new PostgresUnmeteredResultRecoveryRepository(runtime.prisma),
    },
    {
      provide: UnmeteredResultRecoveryService,
      inject: [
        PostgresUnmeteredResultRecoveryRepository,
        USAGE_REPOSITORY,
        END_USER_ERASURE_FENCE,
      ],
      useFactory: (
        recoveryRepository: PostgresUnmeteredResultRecoveryRepository,
        usageRepository: UsageRepositoryPort,
        erasureFence: EndUserErasureFencePort,
      ): UnmeteredResultRecoveryService =>
        new UnmeteredResultRecoveryService(
          recoveryRepository,
          usageRepository,
          erasureFence,
        ),
    },
    {
      provide: UnmeteredResultRecoveryScheduler,
      inject: [UnmeteredResultRecoveryService, appConfig.KEY],
      useFactory: (
        recovery: UnmeteredResultRecoveryService,
        configuration: ConfigType<typeof appConfig>,
      ): UnmeteredResultRecoveryScheduler =>
        new UnmeteredResultRecoveryScheduler(
          recovery,
          configuration.NODE_ENV !== 'test',
        ),
    },
    UnmeteredResultRecoveryMetricsRegistrar,
    {
      provide: UNEXPECTED_FAULT_CAPTURE,
      useFactory: (): UnexpectedFaultCapturePort =>
        initializeSentryUnexpectedFaultCapture(),
    },
    HttpExceptionFilter,
  ],
  exports: [
    METERING_FINALIZER,
    METERING_TELEMETRY,
    DISPATCH_ATTEMPT_RECORD,
    QUOTA_COUNTER,
    HttpExceptionFilter,
  ],
})
export class MeteringModule {}
