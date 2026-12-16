import { internalError } from '@/common/errors/app-error';
import { databaseNow } from '@/modules/writing/grading/infrastructure/database-clock';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import type {
  NewPracticeGrade,
  StoredPracticeGradeRow,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { CandidateGrade } from '@/modules/writing/grading/domain/writing-practice-verification';

const GRADE_COLUMNS = `
  grade_id, exercise_id, environment, organization_id, end_user_id,
  question_no, answer_sha256, outcome, score, feedback, error_code,
  error_retryable, created_at
`;

const INSERT_GRADE_SQL = `
  INSERT INTO writing_practice_grades (
    grade_id,
    exercise_id,
    environment,
    organization_id,
    end_user_id,
    question_no,
    answer_sha256,
    outcome,
    score,
    feedback,
    error_code,
    error_retryable,
    created_at
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, clock_timestamp())
  ON CONFLICT (grade_id) DO NOTHING
  RETURNING ${GRADE_COLUMNS}
`;

interface GradeRow {
  readonly grade_id: string;
  readonly exercise_id: string;
  readonly environment: string;
  readonly organization_id: string;
  readonly end_user_id: string;
  readonly question_no: number;
  readonly answer_sha256: string;
  readonly outcome: string;
  readonly score: number | null;
  readonly feedback: string | null;
  readonly error_code: string | null;
  readonly error_retryable: boolean | null;
  readonly created_at: Date;
}

function storedGrade(row: GradeRow): StoredPracticeGradeRow {
  return {
    gradeId: row.grade_id,
    exerciseId: row.exercise_id,
    environment: row.environment,
    organizationId: row.organization_id,
    endUserId: row.end_user_id,
    questionNo: row.question_no,
    answerSha256: row.answer_sha256,
    outcome: row.outcome === 'succeeded' ? 'succeeded' : 'failed',
    score: row.score,
    feedback: row.feedback,
    errorCode: row.error_code,
    errorRetryable: row.error_retryable,
    createdAt: row.created_at.toISOString(),
  };
}

function matches(
  existing: {
    readonly exerciseId: string;
    readonly environment: string;
    readonly organizationId: string;
    readonly endUserId: string;
    readonly questionNo: number;
    readonly answerSha256: string;
    readonly outcome: string;
    readonly score: number | null;
    readonly feedback: string | null;
    readonly errorCode: string | null;
    readonly errorRetryable: boolean | null;
  },
  grade: NewPracticeGrade,
): boolean {
  return (
    existing.exerciseId === grade.exerciseId &&
    existing.environment === grade.environment &&
    existing.organizationId === grade.organizationId &&
    existing.endUserId === grade.endUserId &&
    existing.questionNo === grade.questionNo &&
    existing.answerSha256 === grade.answerSha256 &&
    existing.outcome === grade.outcome &&
    existing.score === grade.score &&
    existing.feedback === grade.feedback &&
    existing.errorCode === grade.errorCode &&
    existing.errorRetryable === grade.errorRetryable
  );
}

export class PostgresWritingPracticeGradeRepository
  implements WritingPracticeGradeRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async now(transaction?: unknown): Promise<Date> {
    return databaseNow(this.client, transaction);
  }

  async insertGrade(
    transaction: unknown,
    grade: NewPracticeGrade,
  ): Promise<StoredPracticeGradeRow> {
    const client = transaction as Prisma.TransactionClient;
    const inserted = await client.$queryRawUnsafe<GradeRow[]>(
      INSERT_GRADE_SQL,
      grade.gradeId,
      grade.exerciseId,
      grade.environment,
      grade.organizationId,
      grade.endUserId,
      grade.questionNo,
      grade.answerSha256,
      grade.outcome,
      grade.score,
      grade.feedback,
      grade.errorCode,
      grade.errorRetryable,
    );
    const row = inserted[0];
    if (row !== undefined) return storedGrade(row);
    const existing = await client.writingPracticeGrade.findUnique({
      where: { gradeId: grade.gradeId },
    });
    if (existing === null) {
      throw internalError('stored practice grade is missing');
    }
    if (!matches(existing, grade)) {
      throw internalError('stored practice grade differs from the result');
    }
    return {
      gradeId: existing.gradeId,
      exerciseId: existing.exerciseId,
      environment: existing.environment,
      organizationId: existing.organizationId,
      endUserId: existing.endUserId,
      questionNo: existing.questionNo,
      answerSha256: existing.answerSha256,
      outcome: existing.outcome === 'succeeded' ? 'succeeded' : 'failed',
      score: existing.score,
      feedback: existing.feedback,
      errorCode: existing.errorCode,
      errorRetryable: existing.errorRetryable,
      createdAt: existing.createdAt.toISOString(),
    };
  }

  async findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    transaction?: unknown,
  ): Promise<readonly CandidateGrade[]> {
    const client = transaction as Prisma.TransactionClient;
    // Only rows visible to this transaction are committed, so a grade that
    // commits after it can never be selected (ADR-0254 decision 16).
    const rows = await client.writingPracticeGrade.findMany({
      where: {
        environment: owner.environment,
        organizationId: owner.organizationId,
        endUserId: owner.endUserId,
        exerciseId,
      },
      orderBy: [{ createdAt: 'desc' }, { gradeId: 'desc' }],
      select: {
        gradeId: true,
        questionNo: true,
        answerSha256: true,
        outcome: true,
        score: true,
        createdAt: true,
      },
    });
    return rows.map((row) => ({
      gradeId: row.gradeId,
      questionNo: row.questionNo,
      answerSha256: row.answerSha256,
      outcome:
        row.outcome === 'succeeded' || row.outcome === 'failed'
          ? row.outcome
          : (() => {
              throw internalError('stored practice grade outcome is invalid');
            })(),
      score: row.score,
      createdAt: row.createdAt,
    }));
  }

  async recordFailedGrade(grade: NewPracticeGrade): Promise<void> {
    await this.insertGrade(this.client, grade);
  }
}
