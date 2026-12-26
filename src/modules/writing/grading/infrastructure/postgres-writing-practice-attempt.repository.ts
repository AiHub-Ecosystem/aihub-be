import { internalError } from '@/common/errors/app-error';
import { isAihubEnvironment } from '@/common/request-context/aihub-environment';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import type {
  PracticeAttemptPosition,
  SessionAttemptWindow,
  StoredPracticeAttempt,
  WritingPracticeAttemptRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { SubmittedAnswers } from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type {
  GradeVerificationEvidence,
  GradeVerificationReason,
} from '@/modules/writing/grading/domain/writing-practice-verification';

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
    status,
    from_embed_session
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11::jsonb, $12, $13, $14::timestamptz, $15, $16)
  ON CONFLICT (attempt_id) DO NOTHING
  RETURNING attempt_id
`;

const LOCK_EXERCISE_FOR_SESSION_ATTEMPT_SQL = `
  SELECT exercise_id
  FROM writing_practice_exercises
  WHERE exercise_id = $1
    AND environment = $2
    AND organization_id = $3
    AND end_user_id = $4
  FOR NO KEY UPDATE
`;

const COUNT_SESSION_ATTEMPTS_SINCE_SQL = `
  SELECT COUNT(*)::int AS count, MIN(server_receipt_time) AS oldest_in_window
  FROM (
    SELECT server_receipt_time
    FROM writing_practice_attempts
    WHERE exercise_id = $1
      AND from_embed_session = true
      AND server_receipt_time > $2::timestamptz
    ORDER BY server_receipt_time DESC
    LIMIT $3
  ) AS recent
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

  async lockExerciseForSessionAttempt(
    transaction: unknown,
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<boolean> {
    const client = transaction as Prisma.TransactionClient;
    const rows = await client.$queryRawUnsafe<{ exercise_id: string }[]>(
      LOCK_EXERCISE_FOR_SESSION_ATTEMPT_SQL,
      exerciseId,
      owner.environment,
      owner.organizationId,
      owner.endUserId,
    );
    return rows.length > 0;
  }

  async countSessionAttemptsSince(
    transaction: unknown,
    exerciseId: string,
    since: Date,
    limit: number,
  ): Promise<SessionAttemptWindow> {
    const client = transaction as Prisma.TransactionClient;
    const rows = await client.$queryRawUnsafe<
      { count: number; oldest_in_window: Date | null }[]
    >(COUNT_SESSION_ATTEMPTS_SINCE_SQL, exerciseId, since, limit);
    const row = rows[0];
    return {
      count: Number(row?.count ?? 0),
      oldestInWindow: row?.oldest_in_window ?? null,
    };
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
      attempt.fromEmbedSession === true,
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
      existing.fromEmbedSession !== (attempt.fromEmbedSession === true) ||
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

  async listForExercise(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    after: PracticeAttemptPosition | undefined,
    limit: number,
  ): Promise<readonly StoredPracticeAttempt[]> {
    const rows = await this.client.writingPracticeAttempt.findMany({
      where: {
        environment: owner.environment,
        organizationId: owner.organizationId,
        endUserId: owner.endUserId,
        exerciseId,
        ...(after === undefined
          ? {}
          : {
              OR: [
                { serverReceiptTime: { lt: new Date(after.receiptTime) } },
                {
                  serverReceiptTime: new Date(after.receiptTime),
                  attemptId: { lt: after.attemptId },
                },
              ],
            }),
      },
      orderBy: [{ serverReceiptTime: 'desc' }, { attemptId: 'desc' }],
      take: limit,
    });
    return rows.map((row) => {
      if (!isAihubEnvironment(row.environment)) {
        throw internalError('stored practice attempt environment is invalid');
      }
      return {
        attemptId: row.attemptId,
        exerciseId: row.exerciseId,
        environment: row.environment,
        organizationId: row.organizationId,
        endUserId: row.endUserId,
        answersFormat: 'by-question-number',
        answers: parseAnswers(row.answers),
        reportedScore: parseScore(row.reportedScore),
        verifiedScore: parseScore(row.verifiedScore),
        aggregateTenths: row.aggregateTenths,
        gradeVerification: parseVerification(row.gradeVerification),
        durationMs: row.durationMs,
        completedAt: row.completedAt,
        serverReceiptTime: row.serverReceiptTime.toISOString(),
        status: row.status === 'unverified' ? 'unverified' : 'verified',
      };
    });
  }

  async eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    const rows = await this.client.writingPracticeAttempt.findMany({
      where: {
        organizationId: subject.organizationId,
        endUserId: subject.endUserId,
      },
      select: { attemptId: true },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.client.writingPracticeAttempt.deleteMany({
      where: { attemptId: { in: rows.map((row) => row.attemptId) } },
    });
    return result.count;
  }

  async countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return await this.client.writingPracticeAttempt.count({
      where: {
        organizationId: subject.organizationId,
        endUserId: subject.endUserId,
      },
    });
  }
}

function parseScore(value: unknown): StoredPracticeAttempt['reportedScore'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const score = value as Record<string, unknown>;
  return typeof score['correct_count'] === 'number' &&
    typeof score['total'] === 'number'
    ? { correctCount: score['correct_count'], total: score['total'] }
    : null;
}

function parseAnswers(value: unknown): SubmittedAnswers {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw internalError('stored practice attempt answers are invalid');
  }
  const answers: Record<string, string | readonly unknown[]> = {};
  for (const [questionNo, answer] of Object.entries(value)) {
    if (typeof answer !== 'string' && !Array.isArray(answer)) {
      throw internalError('stored practice attempt answer is invalid');
    }
    answers[questionNo] = answer;
  }
  return answers;
}

function parseVerification(value: unknown): GradeVerificationEvidence | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const verification = value as Record<string, unknown>;
  return {
    selectedGradeIds: verification['selected_grade_ids'] as Readonly<
      Record<string, string>
    >,
    reasons: verification['reasons'] as Readonly<
      Record<string, GradeVerificationReason>
    >,
  };
}
