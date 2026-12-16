import { internalError } from '@/common/errors/app-error';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import type {
  StoredPracticeGrade,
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

/** Same conflict rule as the insert: every stored field but the commit time. */
function matches(
  existing: StoredPracticeGrade,
  grade: StoredPracticeGrade,
): boolean {
  const { gradeId: _existingId, ...existingContent } = existing;
  const { gradeId: _gradeId, ...gradeContent } = grade;
  return canonicalJson(existingContent) === canonicalJson(gradeContent);
}

export class PostgresWritingPracticeGradeRepository
  implements WritingPracticeGradeRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async insertGrade(
    transaction: unknown,
    grade: StoredPracticeGrade,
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
    const stored: StoredPracticeGrade = {
      gradeId: existing.gradeId,
      exerciseId: existing.exerciseId,
      environment: existing.environment,
      organizationId: existing.organizationId,
      endUserId: existing.endUserId,
      questionNo: existing.questionNo,
      answerSha256: existing.answerSha256,
      outcome:
        existing.outcome === 'succeeded' || existing.outcome === 'failed'
          ? existing.outcome
          : (() => {
              throw internalError('stored practice grade outcome is invalid');
            })(),
      score: existing.score,
      feedback: existing.feedback,
      errorCode: existing.errorCode,
      errorRetryable: existing.errorRetryable,
    };
    if (!matches(stored, grade)) {
      throw internalError('stored practice grade differs from the result');
    }
    return {
      ...stored,
      createdAt: existing.createdAt.toISOString(),
    };
  }

  async findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    transaction?: unknown,
  ): Promise<readonly CandidateGrade[]> {
    const client = transaction as Prisma.TransactionClient;
    // Only rows visible to this transaction are committed, and the attempt
    // reads its submission boundary after this select, so a grade that
    // commits later is never selected (ADR-0254 decision 16).
    // Known limit: created_at is the INSERT time (clock_timestamp()), not the
    // commit time, so two racing successes can order differently from their
    // commits. The boundary check above still excludes the later commit.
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

  async recordFailedGrade(grade: StoredPracticeGrade): Promise<void> {
    await this.insertGrade(this.client, grade);
  }
}
