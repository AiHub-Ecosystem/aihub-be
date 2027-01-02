import { readFileSync } from 'node:fs';

import { eraseSpeakingSubject } from '@/cli/clients/speaking/speaking-privacy-erasure-client';
import { eraseWritingSubject } from '@/cli/clients/writing/writing-privacy-erasure-client';
import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import type { ReleaseSandboxDispatchReservationsPort } from '@/modules/gateway/public/sandbox-dispatch-budget';
import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import {
  type EndUserErasureStoreSteps,
  type ProviderUnavailableErrorCode,
  countedErasureStep,
  providerErasureOutcome,
  reportedErasureStep,
} from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioErasureRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import {
  EraseSpeakingAudio,
  createOperatorSpeakingSubjectErasure,
} from '@/modules/speaking/public/speaking-audio-upload-sweep';
import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { EraseWritingPracticeExercises } from '@/modules/writing/grading/application/lifecycle/erase-writing-practice-exercises';
import { PostgresWritingPracticeAttemptRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import { PostgresWritingPracticeGradeRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-grade.repository';
import {
  EraseWritingChartUploads,
  type WritingChartUploadStoragePort,
} from '@/modules/writing/public/chart-uploads';
import { EraseWritingPracticeAttempts } from '@/modules/writing/public/grading';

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

export interface OperatorErasureStepDependencies {
  /** The runtime database the stores read (Production or Sandbox). */
  readonly runtime: PrismaClientHolder['prisma'];
  /**
   * Built when the step runs, not when the map is: an object-store
   * configuration fault becomes that step's failed outcome instead of
   * stopping the database-only steps.
   */
  readonly chartStorage: () => WritingChartUploadStoragePort & {
    close?(): Promise<void>;
  };
  readonly audioClient: SpeakingAudioErasureRepositoryPort;
  readonly audioStorage: () => Pick<
    SpeakingAudioAssetStoragePort,
    'deleteObject'
  >;
  readonly releaseSandboxDispatchReservations: ReleaseSandboxDispatchReservationsPort;
  readonly databaseNow: () => Promise<Date>;
}

export interface OperatorErasureStepSet {
  readonly steps: EndUserErasureStoreSteps;
  close(): Promise<void>;
}

/**
 * The workflow's step map, composed once for every caller: the Operator
 * client and the tests inject their own storages and clock but share this
 * wiring, so a step's adapter cannot drift from production.
 */
export function operatorErasureSteps(
  dependencies: OperatorErasureStepDependencies,
): OperatorErasureStepSet {
  const { runtime, audioClient, databaseNow } = dependencies;
  let chartStorage:
    | (WritingChartUploadStoragePort & { close?(): Promise<void> })
    | undefined;
  const speaking = createOperatorSpeakingSubjectErasure(
    runtime,
    dependencies.releaseSandboxDispatchReservations,
  );
  const idempotencyErasure = new PostgresIdempotencySubjectErasure(runtime);
  const attempts = (): EraseWritingPracticeAttempts =>
    new EraseWritingPracticeAttempts(
      new PostgresWritingPracticeAttemptRepository(runtime),
      new PostgresWritingPracticeGradeRepository(runtime),
    );
  const exercises = (): EraseWritingPracticeExercises =>
    new EraseWritingPracticeExercises(
      new PostgresWritingPracticeExerciseRepository(runtime),
    );
  const practiceRouting = (): PostgresWritingPracticeRouting =>
    new PostgresWritingPracticeRouting(runtime);
  const steps: EndUserErasureStoreSteps = {
    idempotencyRecords: countedErasureStep(
      async (subject, limit) =>
        await idempotencyErasure.eraseBatch(subject, limit),
      async (subject) => await idempotencyErasure.countErasable(subject),
    ),
    pendingIdempotency: async (subject) =>
      await idempotencyErasure.countPending(subject),
    // The upload's own result: a refused bucket or a live upload URL keeps the
    // row pending, and dropping that would let the step complete while the
    // subject's chart row and objects survived.
    writingChartUploads: reportedErasureStep(
      async (subject, limit) =>
        await new EraseWritingChartUploads(
          new PostgresWritingChartUploadRepository(runtime),
          (chartStorage ??= dependencies.chartStorage()),
          databaseNow,
        ).execute(subject, limit),
    ),
    speakingAudio: reportedErasureStep(
      async (subject, limit) =>
        await new EraseSpeakingAudio(
          audioClient,
          dependencies.audioStorage(),
          databaseNow,
        ).execute(subject, limit),
    ),
    speakingGradingJobs: countedErasureStep(
      async (subject, limit) => await speaking.jobs.execute(subject, limit),
      async (subject) => await speaking.jobs.countRemaining(subject),
    ),
    speakingResultOwnership: countedErasureStep(
      async (subject, limit) =>
        await speaking.ownership.execute(subject, limit),
      async (subject) => await speaking.ownership.countRemaining(subject),
    ),
    liveSpeakingJobs: async (subject) => await speaking.jobs.countLive(subject),
    // Locked rows are skipped, not erased; the step reports them pending so it
    // cannot complete while one still carries the actor (#2496).
    usageRecords: reportedErasureStep(
      async (subject, limit) =>
        await new PostgresUsageActorAnonymizationRepository(
          runtime,
        ).eraseActorBatch(subject, limit),
    ),
    practiceUpstreams: async (key) =>
      await practiceRouting().listSubjectUpstreams(key),
    writingPracticeAssignments: countedErasureStep(
      async (subject, limit) =>
        await practiceRouting().eraseSubjectAssignments(subject, limit),
      async (subject) =>
        await practiceRouting().countSubjectAssignments(subject),
    ),
    writingPracticeExercises: countedErasureStep(
      async (subject, limit) =>
        (await exercises().execute(subject, limit)).erased,
      async (subject) => await exercises().countRemaining(subject),
    ),
    writingPracticeAttempts: countedErasureStep(
      async (subject, limit) => await attempts().eraseAttempts(subject, limit),
      async (subject) => await attempts().countAttempts(subject),
    ),
    writingPracticeGrades: countedErasureStep(
      async (subject, limit) => await attempts().eraseGrades(subject, limit),
      async (subject) => await attempts().countGrades(subject),
    ),
    writingProvider: realWritingProvider(databaseNow),
    speakingProvider: realSpeakingProvider(databaseNow),
    databaseNow,
  };
  return {
    steps,
    close: async () => await chartStorage?.close?.(),
  };
}

/** Runs one provider erasure call, reading its Operator settings per call. */
async function callProviderErasure(
  setting: string,
  subject: ErasureSubject,
  erase: typeof eraseWritingSubject,
  unavailableErrorCode: ProviderUnavailableErrorCode,
  databaseNow: () => Promise<Date>,
) {
  const requestedAt = await databaseNow();
  const outcome = await erase(
    {
      url: process.env[`${setting}_URL`] ?? '',
      token: tokenFromFile(`${setting}_TOKEN_FILE`),
    },
    subject,
  );
  return providerErasureOutcome(
    outcome,
    requestedAt,
    await databaseNow(),
    unavailableErrorCode,
  );
}

/** The real Writing provider call, reading its Operator settings per call. */
function realWritingProvider(
  databaseNow: () => Promise<Date>,
): EndUserErasureStoreSteps['writingProvider'] {
  return async ({ useDev, subject }) =>
    await callProviderErasure(
      useDev
        ? 'AIHUB_WRITING_PRIVACY_ERASURE_DEV'
        : 'AIHUB_WRITING_PRIVACY_ERASURE',
      subject,
      eraseWritingSubject,
      'writing_provider_unavailable',
      databaseNow,
    );
}

/** The real Speaking provider call, reading its Operator settings per call. */
function realSpeakingProvider(
  databaseNow: () => Promise<Date>,
): EndUserErasureStoreSteps['speakingProvider'] {
  return async ({ subject }) =>
    await callProviderErasure(
      'AIHUB_SPEAKING_PRIVACY_ERASURE',
      subject,
      eraseSpeakingSubject,
      'speaking_provider_unavailable',
      databaseNow,
    );
}
