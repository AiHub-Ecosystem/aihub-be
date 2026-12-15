import type { SubmittedAnswer } from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export type { SubmittedAnswer };

export interface PracticeAttemptScore {
  readonly correctCount: number;
  readonly total: number;
}

export interface StoredPracticeAttempt extends WritingPracticeExerciseOwner {
  readonly attemptId: string;
  readonly exerciseId: string;
  readonly answersFormat: 'by-question-number';
  readonly answers: readonly SubmittedAnswer[];
  readonly reportedScore: PracticeAttemptScore | null;
  readonly verifiedScore: PracticeAttemptScore;
  readonly durationMs: number | null;
  readonly completedAt: string | null;
  readonly serverReceiptTime: string;
  readonly status: 'verified';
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
}

export const WRITING_PRACTICE_ATTEMPT_REPOSITORY = Symbol(
  'WRITING_PRACTICE_ATTEMPT_REPOSITORY',
);

export const WRITING_PRACTICE_ATTEMPT_CLOCK = Symbol(
  'WRITING_PRACTICE_ATTEMPT_CLOCK',
);
