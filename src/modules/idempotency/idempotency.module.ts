import { Module } from '@nestjs/common';

import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import {
  IDEMPOTENCY_REPOSITORY,
  type IdempotencyRepositoryPort,
} from './application/idempotency-repository.port';
import { IdempotencyService } from './application/idempotency-service';
import { IDEMPOTENCY_SERVICE } from './application/idempotency-service.port';
import { IDEMPOTENCY_STORAGE_LOGGER } from './application/idempotency-storage-logger.port';
import {
  UNSTORED_RESULT_RECORDER,
  type UnstoredResultRecorderPort,
} from './application/unstored-result-recorder.port';
import { NestIdempotencyStorageLogger } from './infrastructure/nest-idempotency-storage.logger';
import { PostgresIdempotencyRepository } from './infrastructure/postgres-idempotency.repository';
import { recordUnstoredResult } from './infrastructure/unstored-result-metric';

@Module({
  imports: [PersistenceModule],
  providers: [
    {
      provide: IDEMPOTENCY_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (runtime: PrismaClientHolder): IdempotencyRepositoryPort =>
        new PostgresIdempotencyRepository(runtime.prisma),
    },
    {
      provide: IDEMPOTENCY_STORAGE_LOGGER,
      useClass: NestIdempotencyStorageLogger,
    },
    {
      provide: UNSTORED_RESULT_RECORDER,
      useValue: { recordUnstoredResult },
    },
    {
      provide: IDEMPOTENCY_SERVICE,
      useFactory: (
        repository: IdempotencyRepositoryPort,
        storageLogger: NestIdempotencyStorageLogger,
        unstoredRecorder: UnstoredResultRecorderPort,
      ): IdempotencyService =>
        new IdempotencyService(
          repository,
          Date.now,
          Math.random,
          storageLogger,
          unstoredRecorder,
        ),
      inject: [
        IDEMPOTENCY_REPOSITORY,
        IDEMPOTENCY_STORAGE_LOGGER,
        UNSTORED_RESULT_RECORDER,
      ],
    },
  ],
  exports: [IDEMPOTENCY_SERVICE],
})
export class IdempotencyModule {}
