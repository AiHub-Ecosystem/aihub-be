import { LONGEST_ROUTE_DEADLINE_MS } from '@/common/http/transport/server-timeouts';
import type { WritingPracticeRoutingPort } from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import type { EraseSpeakingGradingJobs } from '@/modules/speaking/grading-jobs/application/erase-speaking-grading-jobs';
import type { EraseSpeakingResultOwnership } from '@/modules/speaking/grading/application/erase-speaking-result-ownership';
import type { EraseWritingPracticeExercises } from '@/modules/writing/grading/application/lifecycle/erase-writing-practice-exercises';
import type {
  EndUserErasureStore,
  ErasureSubject,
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
    countPending(subject: ErasureSubject): Promise<number>;
    eraseBatch(subject: ErasureSubject, limit: number): Promise<number>;
  };
  readonly chartUploads: {
    execute(
      subject: ErasureSubject,
      limit: number,
    ): Promise<{ readonly erased: number; readonly pending: number }>;
  };
  readonly speakingAudio: {
    execute(
      subject: ErasureSubject,
      limit: number,
    ): Promise<{ readonly erased: number; readonly pending: number }>;
  };
  readonly speakingJobs: {
    execute(
      subject: ErasureSubject,
      limit: number,
    ): ReturnType<EraseSpeakingGradingJobs['execute']>;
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
  const subjectOf = (claim: StepClaim): ErasureSubject => claim.subject;
  return {
    drain: async (claim) => {
      const databaseNow = await steps.databaseNow();
      if (
        claim.fenceStartedAt.getTime() + LONGEST_ROUTE_DEADLINE_MS >
        databaseNow.getTime()
      ) {
        return {
          kind: 'unresolved',
          errorCode: 'request_deadline_not_elapsed',
          notBefore: new Date(
            claim.fenceStartedAt.getTime() + LONGEST_ROUTE_DEADLINE_MS,
          ),
        };
      }
      const pending = await steps.idempotency.countPending(subjectOf(claim));
      return pending === 0
        ? {
            kind: 'completed',
            evidence: { pending: 0, checked_at: databaseNow.toISOString() },
          }
        : { kind: 'progress', evidence: { pending } };
    },
    writing_chart_uploads: async (claim) => {
      return await batchedStore(batchSize, async (limit) =>
        steps.chartUploads.execute(subjectOf(claim), limit),
      );
    },
    speaking_audio: async (claim) => {
      return await batchedStore(batchSize, async (limit) =>
        steps.speakingAudio.execute(subjectOf(claim), limit),
      );
    },
    speaking_grading_jobs: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.speakingJobs.execute(subjectOf(claim), limit),
      ),
    speaking_result_ownership: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.speakingOwnership.execute(subjectOf(claim), limit),
      ),
    idempotency_records: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.idempotency.eraseBatch(subjectOf(claim), limit),
      ),
    writing_practice_exercises: async (claim) => {
      const { erased } = await steps.practiceExercises.execute(
        subjectOf(claim),
      );
      return { kind: 'completed', evidence: { erased } };
    },
    usage_records: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.usage.anonymizeActorBatch(subjectOf(claim), limit),
      ),
    writing_dev_provider: async (claim) => {
      const { upstreams, truncated } =
        await steps.practice.listSubjectUpstreams({
          ...subjectOf(claim),
          limit: batchSize,
        });
      // A truncated page may hide a Dev assignment, so it counts as unknown.
      if (!truncated && !upstreams.includes(true)) {
        return { kind: 'completed', evidence: { used_dev: false } };
      }
      return steps.writingProvider({ useDev: true, subject: subjectOf(claim) });
    },
    writing_provider: async (claim) =>
      steps.writingProvider({ useDev: false, subject: subjectOf(claim) }),
    writing_practice_assignments: async (claim) =>
      await batched(batchSize, async (limit) =>
        steps.practice.eraseSubjectAssignments(subjectOf(claim), limit),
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
