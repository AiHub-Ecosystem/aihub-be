import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { CandidateGrade } from '@/modules/writing/grading/domain/writing-practice-verification';

export interface StoredPracticeGrade extends WritingPracticeExerciseOwner {
  readonly gradeId: string;
  readonly exerciseId: string;
  readonly questionNo: number;
  readonly answerSha256: string;
  readonly outcome: 'succeeded' | 'failed';
  readonly score: number | null;
  readonly feedback: string | null;
  readonly errorCode: string | null;
  readonly errorRetryable: boolean | null;
}

export interface StoredPracticeGradeRow extends StoredPracticeGrade {
  readonly createdAt: string;
}

export interface WritingPracticeGradeRepositoryPort {
  /**
   * Inserts a grade inside the caller's completion transaction, stamping
   * `created_at` from the database clock. A matching stored grade is success;
   * different content under the same ID refuses the write.
   */
  insertGrade(
    transaction: unknown,
    grade: StoredPracticeGrade,
  ): Promise<StoredPracticeGradeRow>;
  /** Records a failed provider grade outside a successful completion. */
  recordFailedGrade(grade: StoredPracticeGrade): Promise<void>;
  /**
   * Grades this attempt may select: the same owner and exercise, committed
   * before the attempt, read on the attempt's transaction.
   */
  findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    transaction: unknown,
  ): Promise<readonly CandidateGrade[]>;
  /** Deletes up to `limit` grades of one subject; returns the count. */
  eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number>;
  /** Retained grades of one subject. */
  countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number>;
}

export const WRITING_PRACTICE_GRADE_REPOSITORY = Symbol(
  'WRITING_PRACTICE_GRADE_REPOSITORY',
);
