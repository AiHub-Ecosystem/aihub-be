import type { Provider } from '@nestjs/common';

import {
  RELEASE_SANDBOX_DISPATCH_RESERVATIONS,
  type ReleaseSandboxDispatchReservationsPort,
} from '@/modules/gateway/public/sandbox-dispatch-budget';
import {
  QUOTA_COUNTER,
  type QuotaCounterPort,
} from '@/modules/metering/public/quota-counter';
import {
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { SPEAKING_GRADING_JOB_REPOSITORY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';

/** The repository provider, kept beside its adapter (ADR-0159). */
export const SPEAKING_GRADING_JOB_REPOSITORY_PROVIDER: Provider = {
  provide: SPEAKING_GRADING_JOB_REPOSITORY,
  inject: [
    RUNTIME_PRISMA_CLIENT,
    RELEASE_SANDBOX_DISPATCH_RESERVATIONS,
    QUOTA_COUNTER,
  ],
  useFactory: (
    runtime: PrismaClientHolder,
    releaseSandboxDispatchReservations: ReleaseSandboxDispatchReservationsPort,
    quotaCounter: QuotaCounterPort,
  ) =>
    new PostgresSpeakingGradingJobRepository(
      runtime.prisma,
      releaseSandboxDispatchReservations,
      quotaCounter,
    ),
};
