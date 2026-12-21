import { readFileSync } from 'node:fs';

import { createCliSpeakingAudioAssetStorage } from '@/cli/clients/storage/speaking-audio-storage';
import { createCliWritingChartStorage } from '@/cli/clients/storage/writing-chart-storage';
import { eraseWritingSubject } from '@/cli/clients/writing/writing-privacy-erasure-client';
import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresOrganizationStatusRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-status.repository';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import {
  type EndUserErasureStepExecutors,
  type EndUserErasureStore,
  type EndUserErasureStoreSteps,
  countedErasureStep,
  endUserErasureStepExecutors,
  reportedErasureStep,
  writingProviderOutcome,
} from '@/modules/privacy/public/end-user-erasure';
import {
  EraseSpeakingAudio,
  createOperatorSpeakingSubjectErasure,
} from '@/modules/speaking/public/speaking-audio-upload-sweep';
import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { EraseWritingPracticeExercises } from '@/modules/writing/grading/application/lifecycle/erase-writing-practice-exercises';
import { PostgresWritingPracticeAttemptRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import { PostgresWritingPracticeGradeRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-grade.repository';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';
import { EraseWritingPracticeAttempts } from '@/modules/writing/public/grading';

import { operatorPostgresApplicationName } from './operator-postgres-application-name';
import { createOperatorSpeakingAudioClient } from './operator-speaking-audio-client';

/** The token file is an Operator setting, read once per provider call. */
function tokenFromFile(variable: string): string | undefined {
  const file = process.env[variable];
  if (file === undefined) return undefined;
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return undefined;
  }
}

export interface OperatorEndUserErasureClientInput {
  readonly controlPlaneDatabaseUrl: string;
  readonly runtimeDatabaseUrl: string;
  readonly runtimeScope: 'production' | 'sandbox';
}

export interface OperatorEndUserErasureClient {
  readonly store: EndUserErasureStore;
  readonly organizations: {
    isActive(organizationId: string): Promise<boolean>;
  };
  readonly steps: EndUserErasureStoreSteps;
  readonly executors: EndUserErasureStepExecutors;
  close(): Promise<void>;
}

/** Control-plane workflow state plus the runtime stores one tier can reach. */
export async function createOperatorEndUserErasureClient(
  input: OperatorEndUserErasureClientInput,
): Promise<OperatorEndUserErasureClient> {
  const [{ createOperatorPrismaClient }, repositoryModule, audioClient] =
    await Promise.all([
      import('@/modules/persistence/infrastructure/prisma-client'),
      import(
        '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository'
      ),
      createOperatorSpeakingAudioClient(input.runtimeDatabaseUrl),
    ]);
  const controlPlane = createOperatorPrismaClient(
    'control-plane',
    input.controlPlaneDatabaseUrl,
    operatorPostgresApplicationName('control-plane'),
  );
  const runtime = createOperatorPrismaClient(
    'runtime',
    input.runtimeDatabaseUrl,
    operatorPostgresApplicationName('runtime'),
  );
  const store = new repositoryModule.PostgresEndUserErasureRepository(
    controlPlane.prisma,
  );
  const databaseNow = async (): Promise<Date> => await store.now();
  const { releaseSandboxDispatchReservations } = await import(
    '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget'
  );
  const speaking = createOperatorSpeakingSubjectErasure(
    runtime.prisma,
    releaseSandboxDispatchReservations,
  );
  const idempotencyErasure = new PostgresIdempotencySubjectErasure(
    runtime.prisma,
  );
  const steps: EndUserErasureStoreSteps = {
    idempotencyRecords: countedErasureStep(
      async (subject, limit) =>
        await idempotencyErasure.eraseBatch(subject, limit),
    ),
    pendingIdempotency: async (subject) =>
      await idempotencyErasure.countPending(subject),
    // The upload's own result: a refused bucket or a live upload URL keeps the
    // row pending, and dropping that would let the step complete while the
    // subject's chart row and objects survived.
    writingChartUploads: reportedErasureStep(
      async (subject, limit) =>
        await new EraseWritingChartUploads(
          new PostgresWritingChartUploadRepository(runtime.prisma),
          createCliWritingChartStorage(input.runtimeScope),
          databaseNow,
        ).execute(subject, limit),
    ),
    speakingAudio: reportedErasureStep(
      async (subject, limit) =>
        await new EraseSpeakingAudio(
          audioClient,
          createCliSpeakingAudioAssetStorage(),
          databaseNow,
        ).execute(subject, limit),
    ),
    speakingGradingJobs: countedErasureStep(
      async (subject, limit) => await speaking.jobs.execute(subject, limit),
    ),
    speakingResultOwnership: countedErasureStep(
      async (subject, limit) =>
        await speaking.ownership.execute(subject, limit),
    ),
    liveSpeakingJobs: async (subject) => await speaking.jobs.countLive(subject),
    usageRecords: countedErasureStep(
      async (subject, limit) =>
        await new PostgresUsageActorAnonymizationRepository(
          runtime.prisma,
        ).anonymizeActorBatch(subject, limit),
    ),
    practiceUpstreams: async (key) =>
      await new PostgresWritingPracticeRouting(
        runtime.prisma,
      ).listSubjectUpstreams(key),
    writingPracticeAssignments: countedErasureStep(
      async (subject, limit) =>
        await new PostgresWritingPracticeRouting(
          runtime.prisma,
        ).eraseSubjectAssignments(subject, limit),
    ),
    writingPracticeExercises: countedErasureStep(
      async (subject, limit) =>
        (
          await new EraseWritingPracticeExercises(
            new PostgresWritingPracticeExerciseRepository(runtime.prisma),
          ).execute(subject, limit)
        ).erased,
    ),
    writingPracticeAttempts: countedErasureStep(
      async (subject, limit) =>
        await new EraseWritingPracticeAttempts(
          new PostgresWritingPracticeAttemptRepository(runtime.prisma),
          new PostgresWritingPracticeGradeRepository(runtime.prisma),
        ).eraseAttempts(subject, limit),
    ),
    writingPracticeGrades: countedErasureStep(
      async (subject, limit) =>
        await new EraseWritingPracticeAttempts(
          new PostgresWritingPracticeAttemptRepository(runtime.prisma),
          new PostgresWritingPracticeGradeRepository(runtime.prisma),
        ).eraseGrades(subject, limit),
    ),
    writingProvider: async ({ useDev, subject }) => {
      const setting = useDev
        ? 'AIHUB_WRITING_PRIVACY_ERASURE_DEV'
        : 'AIHUB_WRITING_PRIVACY_ERASURE';
      const requestedAt = await databaseNow();
      const outcome = await eraseWritingSubject(
        {
          url: process.env[`${setting}_URL`] ?? '',
          token: tokenFromFile(`${setting}_TOKEN_FILE`),
        },
        subject,
      );
      return writingProviderOutcome(outcome, requestedAt, await databaseNow());
    },
    databaseNow,
  };
  return {
    store,
    organizations: new PostgresOrganizationStatusRepository(
      controlPlane.prisma,
      async () => await controlPlane.close(),
    ),
    steps,
    executors: endUserErasureStepExecutors(steps),
    close: async () => {
      await Promise.all([
        controlPlane.close(),
        runtime.close(),
        audioClient.close(),
      ]);
    },
  };
}
