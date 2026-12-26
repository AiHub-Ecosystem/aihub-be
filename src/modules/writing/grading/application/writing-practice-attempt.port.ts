import type { PracticeAttemptRecord } from '@/modules/writing/grading/domain/writing-practice-attempt-record';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

/**
 * One stored attempt: the durable record, the owner it belongs to, and the
 * answers-format marker the row carries for future formats.
 */
export type StoredPracticeAttempt = PracticeAttemptRecord &
  WritingPracticeExerciseOwner & {
    readonly answersFormat: 'by-question-number';
  };

/** Attempt write input: callers must state whether the attempt came from an embed session. */
export type InsertPracticeAttemptInput = StoredPracticeAttempt & {
  readonly fromEmbedSession: boolean;
};

/** One keyset position in the newest-first attempt history. */
export interface PracticeAttemptPosition {
  readonly receiptTime: string;
  readonly attemptId: string;
}

export interface WritingPracticeAttemptRepositoryPort {
  /**
   * Writes the immutable attempt inside the caller's completion
   * transaction (see the exercise snapshot port for the opaque handle).
   */
  insertAttempt(
    transaction: unknown,
    attempt: InsertPracticeAttemptInput,
  ): Promise<void>;
  /**
   * At most `limit` attempts of one owner and exercise, newest-first by the
   * server receipt time with the attempt ID as tie-breaker (ADR-0254
   * decision 21). The caller passes `limit + 1` to learn whether a next page
   * exists.
   */
  listForExercise(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    after: PracticeAttemptPosition | undefined,
    limit: number,
  ): Promise<readonly StoredPracticeAttempt[]>;
  /** Deletes up to `limit` attempts of one subject; returns the count. */
  eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number>;
  /** Retained attempts of one subject. */
  countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number>;
  /**
   * Locks the owning exercise row with `FOR NO KEY UPDATE` so concurrent
   * embed-session attempts serialize without blocking API-key inserts.
   * Returns false if the exercise no longer exists for the owner.
   */
  lockExerciseForSessionAttempt(
    transaction: unknown,
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<boolean>;
  /**
   * Inspects up to `limit` newest embed-session attempts for one exercise
   * strictly newer than `since`. Returns the oldest timestamp among them when
   * at least `limit` exist (the limit is reached), otherwise `null`.
   */
  oldestSessionAttemptAtLimit(
    transaction: unknown,
    exerciseId: string,
    since: Date,
    limit: number,
  ): Promise<Date | null>;
  /**
   * The database clock, read inside the same transaction as the grade rows,
   * so the submission boundary and the grade commit times are comparable.
   */
  now(transaction?: unknown): Promise<Date>;
}

export const WRITING_PRACTICE_ATTEMPT_REPOSITORY = Symbol(
  'WRITING_PRACTICE_ATTEMPT_REPOSITORY',
);
