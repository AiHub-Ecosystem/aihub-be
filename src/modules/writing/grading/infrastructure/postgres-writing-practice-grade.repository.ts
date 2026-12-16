import { internalError } from '@/common/errors/app-error';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import type {
  GradeCandidate,
  StoredPracticeGrade,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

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
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz)
  ON CONFLICT (grade_id) DO NOTHING
  RETURNING grade_id
`;

export class PostgresWritingPracticeGradeRepository
  implements WritingPracticeGradeRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async insertGrade(
    transaction: unknown,
    grade: StoredPracticeGrade,
  ): Promise<void> {
    const client = transaction as Prisma.TransactionClient;
    const inserted = await client.$queryRawUnsafe<{ grade_id: string }[]>(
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
      grade.createdAt,
    );
    if (inserted.length > 0) return;
    const existing = await client.writingPracticeGrade.findUnique({
      where: { gradeId: grade.gradeId },
    });
    if (existing === null) {
      throw internalError('stored practice grade is missing');
    }
  }

  async findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    boundary: Date,
    transaction?: unknown,
  ): Promise<readonly GradeCandidate[]> {
    const client =
      transaction === undefined
        ? this.client
        : (transaction as Prisma.TransactionClient);
    const rows = await client.writingPracticeGrade.findMany({
      where: {
        environment: owner.environment,
        organizationId: owner.organizationId,
        endUserId: owner.endUserId,
        exerciseId,
        createdAt: { lte: boundary },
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

  async eraseByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    const result = await this.client.writingPracticeGrade.deleteMany({
      where: {
        organizationId: subject.organizationId,
        endUserId: subject.endUserId,
      },
    });
    return result.count;
  }
}
