import { internalError } from '@/common/errors/app-error';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import type {
  StoredPracticeAttempt,
  WritingPracticeAttemptRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-attempt.port';

const INSERT_ATTEMPT_SQL = `
  INSERT INTO writing_practice_attempts (
    attempt_id,
    exercise_id,
    environment,
    organization_id,
    end_user_id,
    answers_format,
    answers,
    reported_score,
    verified_score,
    aggregate_tenths,
    grade_verification,
    duration_ms,
    completed_at,
    server_receipt_time,
    status
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11::jsonb, $12, $13, $14::timestamptz, $15)
  ON CONFLICT (attempt_id) DO NOTHING
  RETURNING attempt_id
`;

const DATABASE_CLOCK_SQL = 'SELECT clock_timestamp() AS now';

function scoreJson(
  score: StoredPracticeAttempt['reportedScore'],
): string | null {
  return score === null
    ? null
    : JSON.stringify({
        correct_count: score.correctCount,
        total: score.total,
      });
}

export class PostgresWritingPracticeAttemptRepository
  implements WritingPracticeAttemptRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async now(transaction?: unknown): Promise<Date> {
    // The database clock, read on the caller's transaction when it has one:
    // the submission boundary and the grade insert times must come from one
    // clock (ADR-0254 decision 16).
    const queryClient =
      transaction === undefined
        ? this.client
        : (transaction as Prisma.TransactionClient);
    const rows =
      await queryClient.$queryRawUnsafe<{ now: Date }[]>(DATABASE_CLOCK_SQL);
    const row = rows[0];
    if (row === undefined) {
      throw internalError('database clock returned no row');
    }
    return row.now;
  }

  async insertAttempt(
    transaction: unknown,
    attempt: StoredPracticeAttempt,
  ): Promise<void> {
    const client = transaction as Prisma.TransactionClient;
    const inserted = await client.$queryRawUnsafe<{ attempt_id: string }[]>(
      INSERT_ATTEMPT_SQL,
      attempt.attemptId,
      attempt.exerciseId,
      attempt.environment,
      attempt.organizationId,
      attempt.endUserId,
      attempt.answersFormat,
      JSON.stringify(attempt.answers),
      scoreJson(attempt.reportedScore),
      scoreJson(attempt.verifiedScore),
      attempt.aggregateTenths ?? null,
      attempt.gradeVerification === null ||
        attempt.gradeVerification === undefined
        ? null
        : JSON.stringify({
            selected_grade_ids: attempt.gradeVerification.selectedGradeIds,
            reasons: attempt.gradeVerification.reasons,
          }),
      attempt.durationMs,
      attempt.completedAt,
      attempt.serverReceiptTime,
      attempt.status,
    );
    if (inserted.length > 0) return;
    const existing = await client.writingPracticeAttempt.findUnique({
      where: { attemptId: attempt.attemptId },
    });
    if (
      existing === null ||
      existing.exerciseId !== attempt.exerciseId ||
      existing.environment !== attempt.environment ||
      existing.organizationId !== attempt.organizationId ||
      existing.endUserId !== attempt.endUserId ||
      canonicalJson(existing.answers) !== canonicalJson(attempt.answers) ||
      canonicalJson(existing.verifiedScore) !==
        canonicalJson(
          attempt.verifiedScore === null
            ? null
            : {
                correct_count: attempt.verifiedScore.correctCount,
                total: attempt.verifiedScore.total,
              },
        ) ||
      existing.aggregateTenths !== (attempt.aggregateTenths ?? null) ||
      canonicalJson(existing.gradeVerification) !==
        canonicalJson(
          attempt.gradeVerification === null ||
            attempt.gradeVerification === undefined
            ? null
            : {
                selected_grade_ids: attempt.gradeVerification.selectedGradeIds,
                reasons: attempt.gradeVerification.reasons,
              },
        )
    ) {
      throw internalError('stored practice attempt differs from the result');
    }
  }
}
