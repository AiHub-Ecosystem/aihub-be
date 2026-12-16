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

/** What a grade needs to be written; its commit time comes from the database. */
export type NewPracticeGrade = StoredPracticeGrade;

export interface StoredPracticeGradeRow extends StoredPracticeGrade {
  readonly gradeId: string;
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
    grade: NewPracticeGrade,
  ): Promise<StoredPracticeGradeRow>;
  /** Records a failed provider grade outside a successful completion. */
  recordFailedGrade(grade: NewPracticeGrade): Promise<void>;
  /**
   * Grades this attempt may select: the same owner and exercise, committed
   * before the attempt, read on the attempt's transaction.
   */
  findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    transaction?: unknown,
  ): Promise<readonly CandidateGrade[]>;
}

export const WRITING_PRACTICE_GRADE_REPOSITORY = Symbol(
  'WRITING_PRACTICE_GRADE_REPOSITORY',
);

export const WRITING_PRACTICE_GRADE_RECORDS = Symbol(
  'WRITING_PRACTICE_GRADE_RECORDS',
);
