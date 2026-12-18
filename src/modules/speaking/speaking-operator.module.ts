import type { S3Client } from '@aws-sdk/client-s3';

import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';

import type { ReleaseSandboxDispatchReservationsPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import type { QuotaCounterPort } from '@/modules/metering/quota/application/quota-counter.port';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioErasureRepositoryPort,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { PostgresSpeakingAudioErasureRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-erasure.repository';
import { PostgresSpeakingAudioUploadRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-upload.repository';
import {
  S3SpeakingAudioAssetStorage,
  type SpeakingAudioAssetStorageOptions,
} from '@/modules/speaking/audio/infrastructure/s3-speaking-audio-asset.storage';
import { EraseSpeakingGradingJobs } from '@/modules/speaking/grading-jobs/application/erase-speaking-grading-jobs';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';
import { EraseSpeakingResultOwnership } from '@/modules/speaking/grading/application/erase-speaking-result-ownership';
import { PostgresSpeakingV2ResultOwnershipRepository } from '@/modules/speaking/grading/infrastructure/postgres-speaking-v2-result-ownership.repository';

/** Binds Speaking audio persistence for Operator commands. */
export function createOperatorSpeakingAudioUploadRepository(
  prisma: PrismaClientHolder['prisma'],
): SpeakingAudioUploadRepositoryPort {
  return new PostgresSpeakingAudioUploadRepository(prisma);
}

/** Builds the Speaking audio storage an Operator sweep uses on the shared S3 client. */
export function createOperatorSpeakingAudioAssetStorage(
  client: S3Client | undefined,
  options: SpeakingAudioAssetStorageOptions,
): SpeakingAudioAssetStoragePort & { close(): Promise<void> } {
  return new S3SpeakingAudioAssetStorage(client, options);
}

/** Composes the Speaking subject erasure steps the Privacy sweep executes. */
export function createOperatorSpeakingSubjectErasure(
  prisma: PrismaClientHolder['prisma'],
  releaseSandboxDispatchReservations: ReleaseSandboxDispatchReservationsPort,
): {
  readonly jobs: EraseSpeakingGradingJobs;
  readonly ownership: EraseSpeakingResultOwnership;
} {
  return {
    jobs: new EraseSpeakingGradingJobs(
      new PostgresSpeakingGradingJobRepository(
        prisma,
        releaseSandboxDispatchReservations,
        // Erasure never admits a job, so the quota counter is unreachable;
        // the repository requires it only for its createWithAdmission path.
        UNUSED_QUOTA_COUNTER,
      ),
    ),
    ownership: new EraseSpeakingResultOwnership(
      new PostgresSpeakingV2ResultOwnershipRepository(prisma),
    ),
  };
}

const UNUSED_QUOTA_COUNTER: Pick<QuotaCounterPort, 'read'> = {
  read: async () => 0,
};

/** Binds the subject-scoped Speaking audio erasure repository for Operator sweeps. */
export function createOperatorSpeakingAudioErasureRepository(
  prisma: PrismaClientHolder['prisma'],
): SpeakingAudioErasureRepositoryPort {
  return new PostgresSpeakingAudioErasureRepository(prisma);
}
