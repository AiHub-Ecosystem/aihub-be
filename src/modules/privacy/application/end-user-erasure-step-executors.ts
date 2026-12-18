import { LONGEST_ROUTE_DEADLINE_MS } from '@/common/http/transport/server-timeouts';
import type { WritingPracticeRoutingPort } from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import type { IdempotencySubjectErasurePort } from '@/modules/idempotency/public/subject-erasure';
import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type { EraseSpeakingAudio } from '@/modules/speaking/public/speaking-audio-upload-sweep';
import type { EraseSpeakingGradingJobs } from '@/modules/speaking/public/speaking-grading-job-erasure';
import type { EraseSpeakingResultOwnership } from '@/modules/speaking/public/speaking-result-ownership-erasure';
import type { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';
import type {
  EraseWritingPracticeAttempts,
  EraseWritingPracticeExercises,
} from '@/modules/writing/public/grading';
import type {
  EndUserErasureStore,
  StepClaim,
  StepOutcome,
} from './end-user-erasure.port';

export type EndUserErasureStepExecutor = (
  claim: StepClaim,
) => Promise<StepOutcome>;

export type EndUserErasureStepExecutors = Readonly<{
  [Name in ErasureStepName]: EndUserErasureStepExecutor;
}>;

export interface EndUserErasureSweepStore {
  claim: EndUserErasureStore['claim'];
  record: EndUserErasureStore['record'];
}

export interface EndUserErasureStoreSteps {
  readonly idempotency: {
    countPending: IdempotencySubjectErasurePort['countPending'];
    eraseBatch: IdempotencySubjectErasurePort['eraseBatch'];
  };
  readonly chartUploads: {
    execute: EraseWritingChartUploads['execute'];
  };
  readonly speakingAudio: {
    execute: EraseSpeakingAudio['execute'];
  };
  readonly speakingJobs: {
    execute(
      subject: ErasureSubject,
      limit: number,
    ): ReturnType<EraseSpeakingGradingJobs['execute']>;
    /** Erases what it can, then reports jobs whose worker may still write. */
    countLive(subject: ErasureSubject): Promise<number>;
  };
  readonly speakingOwnership: {
    execute(
      subject: ErasureSubject,
      limit: number,
    ): ReturnType<EraseSpeakingResultOwnership['execute']>;
  };
  readonly usage: {
    anonymizeActorBatch(
      subject: ErasureSubject,
      limit: number,
    ): Promise<number>;
  };
  readonly practice: {
    listSubjectUpstreams: WritingPracticeRoutingPort['listSubjectUpstreams'];
    eraseSubjectAssignments(
      subject: ErasureSubject,
      limit: number,
    ): Promise<number>;
  };
  readonly practiceExercises: Pick<EraseWritingPracticeExercises, 'execute'>;
  readonly practiceAttempts: {
    eraseAttempts(
      subject: ErasureSubject,
      limit: number,
    ): ReturnType<EraseWritingPracticeAttempts['eraseAttempts']>;
    eraseGrades(
      subject: ErasureSubject,
      limit: number,
    ): ReturnType<EraseWritingPracticeAttempts['eraseGrades']>;
  };
  readonly writingProvider: (input: {
    readonly useDev: boolean;
    readonly subject: ErasureSubject;
  }) => Promise<StepOutcome>;
  /** Postgres clock for fence age and retry deadlines (D3). */
  readonly databaseNow: () => Promise<Date>;
  readonly batchSize?: number;
}

const LOG_RETENTION_MS = 30 * 24 * 60 * 60_000;

async function batched(
  batchSize: number,
  erase: (limit: number) => Promise<number>,
): Promise<StepOutcome> {
  const erased = await erase(batchSize);
  return erased < batchSize
    ? { kind: 'completed', evidence: { erased } }
    : { kind: 'progress', evidence: { erased } };
}

/** A store batch that also reports what a later call still has to see. */
async function batchedStore(
  batchSize: number,
  erase: (
    limit: number,
  ) => Promise<{ readonly erased: number; readonly pending: number }>,
): Promise<StepOutcome> {
  const result = await erase(batchSize);
  return result.pending === 0 && result.erased < batchSize
    ? { kind: 'completed', evidence: result }
    : { kind: 'progress', evidence: result };
}

/** Binds the workflow's step names to existing store-owned primitives. */
export function endUserErasureStepExecutors(
  steps: EndUserErasureStoreSteps,
): EndUserErasureStepExecutors {
  const batchSize = steps.batchSize ?? 500;
  return {
    drain: async (claim) => {
      const databaseNow = await steps.databaseNow();
      const deadline = new Date(
        claim.fenceStartedAt.getTime() + LONGEST_ROUTE_DEADLINE_MS,
      );
      if (deadline.getTime() > databaseNow.getTime()) {
        // The normal wait for in-flight requests, not a human decision.
        return { kind: 'held', notBefore: deadline };
      }
      const pending = await steps.idempotency.countPending(claim.subject);
      return pending === 0
        ? {
            kind: 'completed',
            evidence: { pending: 0, checked_at: databaseNow.toISOString() },
          }
        : { kind: 'progress', evidence: { pending } };
    },
    writing_chart_uploads: async (claim) => {
      return await batchedStore(batchSize, async (limit) =>
        steps.chartUploads.execute(claim.subject, limit),
      );
    },
    speaking_audio: async (claim) => {
      return await batchedStore(batchSize, async (limit) =>
        steps.speakingAudio.execute(claim.subject, limit),
      );
    },
    speaking_grading_jobs: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.speakingJobs.execute(claim.subject, limit),
      ),
    speaking_result_ownership: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.speakingOwnership.execute(claim.subject, limit),
      ),
    idempotency_records: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.idempotency.eraseBatch(claim.subject, limit),
      ),
    writing_practice_attempts: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.practiceAttempts.eraseAttempts(claim.subject, limit),
      ),
    writing_practice_grades: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.practiceAttempts.eraseGrades(claim.subject, limit),
      ),
    writing_practice_exercises: async (claim) => {
      const { erased } = await steps.practiceExercises.execute(claim.subject);
      return { kind: 'completed', evidence: { erased } };
    },
    usage_records: async (claim) => {
      // A completing Speaking worker writes its actor, so anonymize only once
      // none can still write. Job erasure stays in its own held step.
      const live = await steps.speakingJobs.countLive(claim.subject);
      if (live > 0) {
        return {
          kind: 'held',
          notBefore: new Date((await steps.databaseNow()).getTime() + 60_000),
        };
      }
      return await batched(batchSize, async (limit) =>
        steps.usage.anonymizeActorBatch(claim.subject, limit),
      );
    },
    writing_dev_provider: async (claim) => {
      const { upstreams, truncated } =
        await steps.practice.listSubjectUpstreams({
          ...claim.subject,
          limit: batchSize,
        });
      // A truncated page may hide a Dev assignment, so it counts as unknown.
      if (!truncated && !upstreams.includes(true)) {
        return { kind: 'completed', evidence: { used_dev: false } };
      }
      return steps.writingProvider({ useDev: true, subject: claim.subject });
    },
    writing_provider: async (claim) =>
      steps.writingProvider({ useDev: false, subject: claim.subject }),
    writing_practice_assignments: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.practice.eraseSubjectAssignments(claim.subject, limit),
      ),
    speaking_provider: async () => ({
      kind: 'action_required',
      errorCode: 'no_provider_contract',
    }),
    logs: async (claim) =>
      (await steps.databaseNow()).getTime() - claim.fenceStartedAt.getTime() >=
      LOG_RETENTION_MS
        ? { kind: 'completed', evidence: { retention_days: 30 } }
        : { kind: 'held' },
    backups: async () => ({
      kind: 'completed',
      evidence: { restore_replay: true, dump_retention_days: 365 },
    }),
  };
}
