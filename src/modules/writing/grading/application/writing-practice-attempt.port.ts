import type { SubmittedAnswers } from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { GradeVerificationReason } from '@/modules/writing/grading/domain/writing-practice-verification';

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
  readonly aggregateTenths: number | null;
  readonly gradeVerification: {
    readonly selectedGradeIds: Readonly<Record<string, string>>;
    readonly reasons: Readonly<Record<string, GradeVerificationReason>>;
  } | null;
  readonly durationMs: number | null;
  readonly completedAt: string | null;
  readonly serverReceiptTime: string;
  readonly status: 'verified' | 'unverified';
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
   * The database clock, read inside the same transaction as the grade rows,
   * so the submission boundary and the grade commit times are comparable.
   */
  now(transaction?: unknown): Promise<Date>;
}

export const WRITING_PRACTICE_ATTEMPT_REPOSITORY = Symbol(
  'WRITING_PRACTICE_ATTEMPT_REPOSITORY',
);
