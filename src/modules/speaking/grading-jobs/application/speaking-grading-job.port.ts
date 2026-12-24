import type { AppError } from '@/common/errors/app-error';
import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import type {
  MeteringStatus,
  StoredMeteringEvidence,
} from '@/modules/metering/public/metering-finalizer';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';

import type {
  NewSpeakingGradingJob,
  SpeakingGradingJob,
  SpeakingGradingJobError,
  SpeakingGradingJobKeyedLookup,
  SpeakingGradingJobOwner,
} from './speaking-grading-job';

export type SpeakingGradingJobOrganizationClass =
  | 'self_serve'
  | 'provisioned'
  | 'sandbox';

export interface SpeakingGradingJobWithOrganizationClass
  extends SpeakingGradingJob {
  readonly organizationClass: SpeakingGradingJobOrganizationClass;
}

/**
 * Durable job state in Postgres, the source of truth (ADR-0159). Every state
 * change is conditional on the current state so two workers, or two deployment
 * slots running the sweep, can never both win. A method that reports `false`,
 * `undefined` or an empty list changed nothing.
 */
export type SpeakingGradingJobCreationOutcome =
  | { created: true }
  | {
      created: false;
      existingJobId: string;
      /** The authoritative in-flight re-check under the lock found no room. */
      inFlightRefused?: true;
    };

/**
 * What admission spent outside Postgres, and gives back if the job row never
 * commits. `release` must never throw: a compensation failure cannot replace
 * the reason the submission was refused.
 */
export type SpeakingGradingJobAdmissionRelease = () => Promise<void>;

/** What one admission attempt decided, and what it spent if it admitted. */
export type SpeakingGradingJobAdmission =
  | { readonly admitted: false }
  | {
      readonly admitted: true;
      readonly release?: SpeakingGradingJobAdmissionRelease;
    };

export interface SpeakingGradingJobBacklog {
  readonly organizationCount: number;
  readonly environmentCount: number;
  readonly oldestRunningAt: Date | null;
}

export interface SpeakingGradingJobRepositoryPort {
  /** Commits a new job as `queued`. */
  create(job: NewSpeakingGradingJob): Promise<void>;

  /**
   * Runs graded admission outside PostgreSQL, then serializes the authoritative
   * backlog and in-flight re-checks with insertion across the Environment.
   * Admission returns
   * its own compensation, which this method runs whenever the job row does not
   * commit: a late in-flight refusal, a unique-violation recovery, or a
   * rollback the driver reports.
   *
   * Ordering: spend, then commit, then compensate on abort (#1992). The chosen
   * alternative — commit first and spend afterwards — cannot hold the monthly
   * quota for work that is not accepted yet, because a concurrent submit would
   * read a quota that no row reserves. The cost is a process that dies between
   * the spend and the commit: the job row never exists, so no sweep can find it
   * and the Sandbox reservation stays consumed until #851 reclaims reservations
   * that never dispatched. A crash there loses at most one dispatch unit for the
   * month; a rollback, which is the case this contract makes recoverable, loses
   * none. The monthly quota counter is not among those spends: submit only reads
   * it, and the counter is incremented at metering, after the job completes.
   *
   * A false-positive admission is possible when two callers read the same
   * remaining quota before either inserts. Under the lock, the application-owned
   * policy decides the winner and the loser is compensated; no second admission
   * decision is made. Bounds come from the Redis command timeout and each
   * PostgreSQL transaction timeout, not from one spanning deadline.
   */
  createWithAdmission(input: {
    readonly job: NewSpeakingGradingJob;
    readonly monthlyQuota: number | null;
    /** Pure capacity policy, evaluated before admission and again under the insert lock. */
    readonly backlogRefusal: (
      backlog: SpeakingGradingJobBacklog,
    ) => AppError | undefined;
    readonly admit: (
      monthlyQuota: number | null,
      /** Early backlog refusals charge rate/retry admission only. */
      repeatOnly?: true,
    ) => Promise<SpeakingGradingJobAdmission>;
    /** Pure application policy for the authoritative counter-plus-reservation check. */
    readonly hasQuotaRoom: (inFlight: number, monthlyUsage: number) => boolean;
  }): Promise<SpeakingGradingJobCreationOutcome>;

  /** The non-terminal job whichever holds this idempotency key in an Environment, if any. */
  findByIdempotencyKey(
    input: SpeakingGradingJobKeyedLookup,
  ): Promise<SpeakingGradingJob | undefined>;

  /** The job only when it belongs to this Organization, End-User ID and Environment. */
  findOwned(
    owner: SpeakingGradingJobOwner,
    jobId: string,
  ): Promise<SpeakingGradingJob | undefined>;

  /** Deletes every job for one Organization and End-User in this database. */
  eraseByEndUser(input: ErasureSubject, limit: number): Promise<number>;

  /** Every job of the subject still in this database, whatever its status. */
  countByEndUser(input: ErasureSubject): Promise<number>;

  /**
   * Jobs of the subject whose worker may still write an actor row: `queued`,
   * `running`, or finished within `quotaReservationReleaseAfterMs`, because the
   * worker writes the usage row after it marks the job finished (#2259).
   */
  countLiveByEndUser(input: ErasureSubject): Promise<number>;

  /**
   * `queued` -> `running` with a lease; `undefined` when another worker owns it
   * or it is terminal. A queued job created before `expireBefore` is atomically
   * settled as `JOB_EXPIRED` and returned as failed, so an outage cannot
   * dispatch it before the sweep.
   */
  claim(input: {
    readonly jobId: string;
    readonly now: Date;
    readonly leaseExpiresAt: Date;
    readonly expireBefore: Date;
  }): Promise<SpeakingGradingJobWithOrganizationClass | undefined>;

  /** Claims the fair next job under its copied Organization limit, or expires one old queued job. */
  claimNext(input: {
    readonly environment: SpeakingAudioEnvironment;
    readonly now: Date;
    readonly leaseExpiresAt: Date;
    readonly expireBefore: Date;
  }): Promise<SpeakingGradingJobWithOrganizationClass | undefined>;

  /** `running` without a dispatch mark -> `queued`, for a worker that must wait (no Concurrency permit). */
  returnToQueue(jobId: string): Promise<boolean>;

  /** Records that the AI Service call is about to start; only on a `running` job not yet marked. */
  markDispatchStarted(jobId: string, now: Date): Promise<boolean>;

  /**
   * Atomically settles `running` with its result, its Metering evidence
   * (#510: the evidence exists exactly when the result does) and
   * response/optional Part ownership; otherwise writes nothing. Quota
   * reservation remains active.
   */
  succeed(input: {
    readonly jobId: string;
    readonly result: SpeakingV2QuestionResult;
    readonly completedAt: Date;
    /** Always carried: the evidence exists exactly when the result does (#510). */
    readonly meteringEvidence: StoredMeteringEvidence;
  }): Promise<boolean>;

  /**
   * Stores Metering evidence on a `failed` job whose provider result
   * arrived after the sweep already ended it (#510). Writes nothing when
   * the job is not failed or already carries evidence.
   */
  recordLateMeteringEvidence(input: {
    readonly jobId: string;
    readonly meteringEvidence: StoredMeteringEvidence;
  }): Promise<boolean>;

  /** Releases successful job's monthly-quota reservation after metering handoff. */
  releaseQuotaReservation(jobId: string): Promise<boolean>;

  /** Runs metering and reservation settlement under the Organization quota lock. */
  settleQuotaReservation(input: {
    readonly jobId: string;
    readonly organizationId: string;
    readonly settle: () => Promise<MeteringStatus | undefined>;
  }): Promise<void>;

  /** Fails a non-terminal job, optionally only while its dispatch mark is unset. */
  fail(input: {
    readonly jobId: string;
    readonly error: SpeakingGradingJobError;
    readonly completedAt: Date;
    readonly onlyBeforeDispatch?: true;
  }): Promise<boolean>;

  /** Active quota reservations (`queued`, `running`, or `succeeded` whose meter has not counted it yet) for the Organization and Environment, whatever month they were created in. */
  countInFlight(input: {
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<number>;

  /** Oldest queued creation time in each Environment, or undefined for an empty queue. */
  oldestQueuedCreatedAt(): Promise<
    Readonly<Record<SpeakingAudioEnvironment, Date | undefined>>
  >;

  // Sweep steps (ADR-0159 decision 6). Each is one conditional statement.

  /** Ids of jobs still `queued` that were created before `createdBefore`, oldest first. */
  listStaleQueued(input: {
    readonly createdBefore: Date;
    readonly limit: number;
  }): Promise<
    readonly { jobId: string; environment: SpeakingAudioEnvironment }[]
  >;

  /** `running` jobs with no dispatch mark and an expired lease -> `queued`; returns their ids. */
  releaseExpiredLeases(
    now: Date,
  ): Promise<
    readonly { jobId: string; environment: SpeakingAudioEnvironment }[]
  >;

  /** `running` jobs whose dispatch started before `startedBefore` -> `failed` with `error`. */
  interruptStaleDispatches(input: {
    readonly startedBefore: Date;
    readonly error: SpeakingGradingJobError;
    readonly completedAt: Date;
  }): Promise<readonly SpeakingGradingJob[]>;

  /** `queued` jobs created before `createdBefore` -> `failed` with `error`; returned so Sandbox reservations can be released. */
  expireQueued(input: {
    readonly createdBefore: Date;
    readonly error: SpeakingGradingJobError;
    readonly completedAt: Date;
  }): Promise<readonly SpeakingGradingJobWithOrganizationClass[]>;

  /** `succeeded` jobs completed before `completedBefore` that still hold a quota reservation (metering handoff never released it) -> reservation released; returns how many. */
  releaseSettledQuotaReservations(completedBefore: Date): Promise<number>;

  /** Deletes jobs created before `createdBefore`; returns how many. */
  deleteCreatedBefore(createdBefore: Date): Promise<number>;
}

export type RecordSpeakingGradingJobOutcome = (
  outcome: 'succeeded' | 'failed',
  count: number,
) => void;

export interface SpeakingGradingJobMetricsPort {
  recordQueueWait(input: {
    readonly environment: SpeakingAudioEnvironment;
    readonly organizationClass: SpeakingGradingJobOrganizationClass;
    readonly seconds: number;
  }): void;
  recordDuration(input: {
    readonly environment: SpeakingAudioEnvironment;
    readonly seconds: number;
  }): void;
  recordExpired(input: {
    readonly environment: SpeakingAudioEnvironment;
    readonly organizationClass: SpeakingGradingJobOrganizationClass;
    readonly count: number;
  }): void;
  recordPermitRefusal(input: {
    readonly environment: SpeakingAudioEnvironment;
  }): void;
}

export function observeSpeakingGradingJobOutcome(
  record: RecordSpeakingGradingJobOutcome | undefined,
  outcome: Parameters<RecordSpeakingGradingJobOutcome>[0],
  count = 1,
): void {
  try {
    record?.(outcome, count);
  } catch {
    // A metrics failure cannot interrupt settlement or sweep recovery.
  }
}

/**
 * The BullMQ execution queue: a wake-up signal carrying only the job id. The
 * adapter sets BullMQ's job id to `jobId`, one attempt, no stalled re-runs, and
 * removal on completion and failure, so a later enqueue of the same id is
 * accepted. Production and Sandbox use separate queues.
 */
export interface SpeakingGradingJobQueuePort {
  enqueue(input: {
    readonly jobId: string;
    readonly environment: SpeakingAudioEnvironment;
    readonly delayMs?: number;
  }): Promise<void>;
}

export const SPEAKING_GRADING_JOB_REPOSITORY = Symbol(
  'SPEAKING_GRADING_JOB_REPOSITORY',
);
export const SPEAKING_GRADING_JOB_QUEUE = Symbol('SPEAKING_GRADING_JOB_QUEUE');
export const SPEAKING_GRADING_JOB_OUTCOME_RECORDER = Symbol(
  'SPEAKING_GRADING_JOB_OUTCOME_RECORDER',
);
export const SPEAKING_GRADING_JOB_METRICS_RECORDER = Symbol(
  'SPEAKING_GRADING_JOB_METRICS_RECORDER',
);
