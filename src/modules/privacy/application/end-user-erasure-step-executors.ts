import { LONGEST_ROUTE_DEADLINE_MS } from '@/common/http/transport/server-timeouts';
import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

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

/** What one bounded erasure pass over a store reports back to the workflow. */
export interface ErasureBatch {
  readonly erased: number;
  readonly pending: number;
}

/** Per-batch counters sum; snapshot fields keep the latest value (D6). */
const COUNTER_KEYS = new Set(['erased', 'deleted', 'anonymized']);
/** What one recorded batch keeps: its counters and the remainder it saw. */
const BATCH_KEYS = new Set([...COUNTER_KEYS, 'pending']);
/**
 * How many recent batches one step keeps beside its summed totals. A step
 * retried for days would otherwise grow jsonb without bound and print one
 * ever-longer CLI line; the totals stay exact, the tail is what is bounded.
 */
export const RETAINED_BATCH_COUNT = 20;

/**
 * What one recorded batch keeps: its counts (erased, deleted, anonymized,
 * pending), never a code, timestamp or identifier. The sweep's per-batch
 * report and the durable step evidence share this one definition.
 */
export function batchCounts(
  evidence: Record<string, unknown>,
): Record<string, number> | undefined {
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(evidence)) {
    if (BATCH_KEYS.has(key) && typeof value === 'number') counts[key] = value;
  }
  return Object.keys(counts).length === 0 ? undefined : counts;
}

/**
 * The one capability the workflow needs from each owning store: erase at most
 * `limit` subject-owned rows and say how many it saw but must leave for a
 * later pass (a live lease, a pending upload). A store that cannot promise
 * this shape does not belong in the steps below.
 */
export interface ErasureStoreStep {
  eraseBatch(subject: ErasureSubject, limit: number): Promise<ErasureBatch>;
}

/** Adapts a store primitive that reports only the rows it erased. */
export function countedErasureStep(
  erase: (subject: ErasureSubject, limit: number) => Promise<number>,
): ErasureStoreStep {
  return {
    eraseBatch: async (subject, limit) => ({
      erased: await erase(subject, limit),
      pending: 0,
    }),
  };
}

/** Adapts a store primitive that already reports erased and pending rows. */
export function reportedErasureStep(
  erase: (subject: ErasureSubject, limit: number) => Promise<ErasureBatch>,
): ErasureStoreStep {
  return { eraseBatch: erase };
}

/** One bounded page of upstreams a subject's practice assignments still use. */
export interface PracticeUpstreamsPage {
  readonly upstreams: readonly boolean[];
  readonly truncated: boolean;
}

/**
 * Every store and probe the workflow's steps are bound to. Each erase member
 * has the same shape, so the workflow has one completion rule; the three
 * probes read state without erasing it, and `writingProvider` is an external
 * call rather than a store.
 */
export interface EndUserErasureStoreSteps {
  readonly writingChartUploads: ErasureStoreStep;
  readonly speakingAudio: ErasureStoreStep;
  readonly speakingGradingJobs: ErasureStoreStep;
  readonly speakingResultOwnership: ErasureStoreStep;
  readonly idempotencyRecords: ErasureStoreStep;
  readonly writingPracticeAttempts: ErasureStoreStep;
  readonly writingPracticeGrades: ErasureStoreStep;
  readonly writingPracticeExercises: ErasureStoreStep;
  readonly usageRecords: ErasureStoreStep;
  readonly writingPracticeAssignments: ErasureStoreStep;
  /** In-flight idempotency rows the drain waits for instead of erasing. */
  readonly pendingIdempotency: (subject: ErasureSubject) => Promise<number>;
  /** Speaking jobs whose worker may still write the subject's usage. */
  readonly liveSpeakingJobs: (subject: ErasureSubject) => Promise<number>;
  readonly practiceUpstreams: (key: {
    readonly organizationId: string;
    readonly endUserId: string;
    readonly limit: number;
  }) => Promise<PracticeUpstreamsPage>;
  readonly writingProvider: (input: {
    readonly useDev: boolean;
    readonly subject: ErasureSubject;
  }) => Promise<StepOutcome>;
  /** Postgres clock for fence age and retry deadlines (D3). */
  readonly databaseNow: () => Promise<Date>;
}

export interface EndUserErasureExecutorOptions {
  readonly batchSize?: number;
}

/** The workflow-store operations a sweep needs, without the operator surface. */
export interface EndUserErasureSweepStore {
  claim: EndUserErasureStore['claim'];
  record: EndUserErasureStore['record'];
}

/** What a declared step gate may read before deciding. */
export interface ErasureStepGateContext {
  readonly claim: StepClaim;
  readonly batchSize: number;
  readonly databaseNow: () => Promise<Date>;
  readonly liveSpeakingJobs: (subject: ErasureSubject) => Promise<number>;
  readonly practiceUpstreams: (key: {
    readonly organizationId: string;
    readonly endUserId: string;
    readonly limit: number;
  }) => Promise<PracticeUpstreamsPage>;
}

/**
 * A gate answers "may this step run now?" before its executor erases or calls
 * anything: `undefined` means run, any other outcome is the step's answer.
 * Declaring it here (rather than inside a body) keeps every dynamic ordering
 * rule in one map the graph, the reader and the specs can see. The static
 * `after`/`heldBy` rules stay in the step graph, which the claim scan applies.
 */
export type ErasureStepGate = (
  context: ErasureStepGateContext,
) => Promise<StepOutcome | undefined>;

const LOG_RETENTION_MS = 30 * 24 * 60 * 60_000;

/**
 * The dynamic gates, one per step that has a rule the static graph cannot
 * express.
 */
export const ERASURE_STEP_GATES: Readonly<
  Partial<Record<ErasureStepName, ErasureStepGate>>
> = {
  // A completing Speaking worker writes its actor, so usage is anonymized only
  // once none can still write. Job erasure stays in its own held step.
  usage_records: async ({ claim, databaseNow, liveSpeakingJobs }) => {
    const live = await liveSpeakingJobs(claim.subject);
    if (live === 0) return undefined;
    return {
      kind: 'held',
      notBefore: new Date((await databaseNow()).getTime() + 60_000),
    };
  },
  logs: async ({ claim, databaseNow }) =>
    (await databaseNow()).getTime() - claim.fenceStartedAt.getTime() >=
    LOG_RETENTION_MS
      ? undefined
      : { kind: 'held' },
  // A truncated page may hide a Dev assignment, so it counts as unknown.
  writing_dev_provider: async ({ claim, batchSize, practiceUpstreams }) => {
    const { upstreams, truncated } = await practiceUpstreams({
      ...claim.subject,
      limit: batchSize,
    });
    return !truncated && !upstreams.includes(true)
      ? { kind: 'completed', evidence: { used_dev: false } }
      : undefined;
  },
};

/** Runs the declared gate for one step, if it has one. */
export async function stepGate(
  context: ErasureStepGateContext,
): Promise<StepOutcome | undefined> {
  return await ERASURE_STEP_GATES[context.claim.stepName]?.(context);
}

/**
 * One pass over a store: complete once the store has nothing pending and the
 * pass was short; otherwise there is more to erase.
 */
async function batchedStep(
  batchSize: number,
  step: ErasureStoreStep,
  subject: ErasureSubject,
): Promise<StepOutcome> {
  const result = await step.eraseBatch(subject, batchSize);
  const evidence: Record<string, unknown> = { ...result };
  return result.pending === 0 && result.erased < batchSize
    ? { kind: 'completed', evidence }
    : { kind: 'progress', evidence };
}

/** Binds the workflow's step names to the stores and probes they run on. */
export function endUserErasureStepExecutors(
  steps: EndUserErasureStoreSteps,
  options: EndUserErasureExecutorOptions = {},
): EndUserErasureStepExecutors {
  const batchSize = options.batchSize ?? 500;
  const gateContext = (claim: StepClaim): ErasureStepGateContext => ({
    claim,
    batchSize,
    databaseNow: steps.databaseNow,
    liveSpeakingJobs: steps.liveSpeakingJobs,
    practiceUpstreams: steps.practiceUpstreams,
  });
  /** Runs the declared gate, then the step's own work. */
  const gated =
    (
      work: (claim: StepClaim) => Promise<StepOutcome>,
    ): EndUserErasureStepExecutor =>
    async (claim) =>
      (await stepGate(gateContext(claim))) ?? (await work(claim));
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
      const pending = await steps.pendingIdempotency(claim.subject);
      return pending === 0
        ? {
            kind: 'completed',
            evidence: { pending: 0, checked_at: databaseNow.toISOString() },
          }
        : { kind: 'progress', evidence: { pending } };
    },
    writing_chart_uploads: async (claim) =>
      await batchedStep(batchSize, steps.writingChartUploads, claim.subject),
    speaking_audio: async (claim) =>
      await batchedStep(batchSize, steps.speakingAudio, claim.subject),
    speaking_grading_jobs: async (claim) =>
      await batchedStep(batchSize, steps.speakingGradingJobs, claim.subject),
    speaking_result_ownership: async (claim) =>
      await batchedStep(
        batchSize,
        steps.speakingResultOwnership,
        claim.subject,
      ),
    idempotency_records: async (claim) =>
      await batchedStep(batchSize, steps.idempotencyRecords, claim.subject),
    writing_practice_attempts: async (claim) =>
      await batchedStep(
        batchSize,
        steps.writingPracticeAttempts,
        claim.subject,
      ),
    writing_practice_grades: async (claim) =>
      await batchedStep(batchSize, steps.writingPracticeGrades, claim.subject),
    writing_practice_exercises: async (claim) =>
      await batchedStep(
        batchSize,
        steps.writingPracticeExercises,
        claim.subject,
      ),
    usage_records: gated(
      async (claim) =>
        await batchedStep(batchSize, steps.usageRecords, claim.subject),
    ),
    writing_dev_provider: gated(
      async (claim) =>
        await steps.writingProvider({ useDev: true, subject: claim.subject }),
    ),
    writing_provider: async (claim) =>
      steps.writingProvider({ useDev: false, subject: claim.subject }),
    writing_practice_assignments: async (claim) =>
      await batchedStep(
        batchSize,
        steps.writingPracticeAssignments,
        claim.subject,
      ),
    speaking_provider: async () => ({
      kind: 'action_required',
      errorCode: 'no_provider_contract',
    }),
    logs: gated(async () => ({
      kind: 'completed',
      evidence: { retention_days: 30 },
    })),
    backups: async () => ({
      kind: 'completed',
      evidence: { restore_replay: true, dump_retention_days: 365 },
    }),
  };
}
