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
  readonly createdAt: string;
}

export interface WritingPracticeGradeRepositoryPort {
  /**
   * Inserts a grade inside the caller's completion transaction, stamping
   * `created_at` and the attempt boundary from the database clock, and
   * returns the stored grade with that timestamp.
   */
  insertGrade(
    transaction: unknown,
    grade: StoredPracticeGrade,
  ): Promise<StoredPracticeGrade>;
  /** Records a failed provider grade outside a successful completion. */
  recordFailedGrade(grade: StoredPracticeGrade): Promise<void>;
  /** The database clock: the same clock the grade rows are stamped with. */
  now(transaction?: unknown): Promise<Date>;
  findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    boundary: Date,
    transaction?: unknown,
  ): Promise<readonly CandidateGrade[]>;
}

export const WRITING_PRACTICE_GRADE_REPOSITORY = Symbol(
  'WRITING_PRACTICE_GRADE_REPOSITORY',
);

export const WRITING_PRACTICE_GRADE_RECORDS = Symbol(
  'WRITING_PRACTICE_GRADE_RECORDS',
);
