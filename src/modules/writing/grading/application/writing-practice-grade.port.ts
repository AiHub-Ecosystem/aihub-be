import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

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

export interface GradeCandidate {
  readonly gradeId: string;
  readonly questionNo: number;
  readonly answerSha256: string;
  readonly outcome: 'succeeded' | 'failed';
  readonly score: number | null;
  readonly createdAt: Date;
}

export interface WritingPracticeGradeRepositoryPort {
  insertGrade(transaction: unknown, grade: StoredPracticeGrade): Promise<void>;
  /** Records a failed provider grade outside a successful completion. */
  recordFailedGrade(grade: StoredPracticeGrade): Promise<void>;
  findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    boundary: Date,
    transaction?: unknown,
  ): Promise<readonly GradeCandidate[]>;
  eraseByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number>;
}

export function successfulPracticeGrade(
  grade: StoredPracticeGrade,
  score: number,
  feedback: string,
): StoredPracticeGrade {
  return {
    ...grade,
    outcome: 'succeeded',
    score,
    feedback,
    errorCode: null,
    errorRetryable: null,
  };
}

export function failedPracticeGrade(
  grade: StoredPracticeGrade,
  errorCode: string,
  errorRetryable: boolean,
): StoredPracticeGrade {
  return {
    ...grade,
    outcome: 'failed',
    score: null,
    feedback: null,
    errorCode,
    errorRetryable,
  };
}

export const WRITING_PRACTICE_GRADE_REPOSITORY = Symbol(
  'WRITING_PRACTICE_GRADE_REPOSITORY',
);

export const WRITING_PRACTICE_GRADE_CLOCK = Symbol(
  'WRITING_PRACTICE_GRADE_CLOCK',
);
