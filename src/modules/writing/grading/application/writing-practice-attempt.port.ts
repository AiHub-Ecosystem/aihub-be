import type { SubmittedAnswers } from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { GradeVerificationEvidence } from '@/modules/writing/grading/domain/writing-practice-verification';

export interface PracticeAttemptScore {
  readonly correctCount: number;
  readonly total: number;
}

export interface StoredPracticeAttempt extends WritingPracticeExerciseOwner {
  readonly attemptId: string;
  readonly exerciseId: string;
  readonly answersFormat: 'by-question-number';
  readonly answers: SubmittedAnswers;
  readonly reportedScore: PracticeAttemptScore | null;
  readonly verifiedScore: PracticeAttemptScore | null;
  readonly aggregateTenths?: number | null;
  readonly gradeVerification?: GradeVerificationEvidence | null;
  readonly durationMs: number | null;
  readonly completedAt: string | null;
  readonly serverReceiptTime: string;
  readonly status: 'verified' | 'unverified';
}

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
    attempt: StoredPracticeAttempt,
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
  /**
   * The database clock, read inside the same transaction as the grade rows,
   * so the submission boundary and the grade commit times are comparable.
   */
  now(transaction?: unknown): Promise<Date>;
}

export const WRITING_PRACTICE_ATTEMPT_REPOSITORY = Symbol(
  'WRITING_PRACTICE_ATTEMPT_REPOSITORY',
);
