import { internalError } from '@/common/errors/app-error';
import { isAihubEnvironment } from '@/common/request-context/aihub-environment';
import { canonicalJson } from '@/common/serialization/canonical-json';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type {
  InsertPracticeAttemptInput,
  PracticeAttemptPosition,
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

const OLDEST_SESSION_ATTEMPT_AT_LIMIT_SQL = `
  SELECT CASE WHEN COUNT(*) >= $3 THEN MIN(server_receipt_time) END AS oldest_in_window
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
        : (transaction as PrismaTransactionClient);
    const rows = await queryRawRows<{ now: Date }>(
      queryClient,
      DATABASE_CLOCK_SQL,
      [],
      {
        now: 'pg/timestamptz-date@1',
      },
    );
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
    const client = transaction as PrismaTransactionClient;
    const rows = await queryRawRows<{ exercise_id: string }>(
      client,
      LOCK_EXERCISE_FOR_SESSION_ATTEMPT_SQL,
      [exerciseId, owner.environment, owner.organizationId, owner.endUserId],
      { exercise_id: 'pg/text@1' },
    );
    return rows.length > 0;
  }

  async oldestSessionAttemptAtLimit(
    transaction: unknown,
    exerciseId: string,
    since: Date,
    limit: number,
  ): Promise<Date | null> {
    const client = transaction as PrismaTransactionClient;
    const rows = await queryRawRows<{ oldest_in_window: Date | null }>(
      client,
      OLDEST_SESSION_ATTEMPT_AT_LIMIT_SQL,
      [exerciseId, since, limit],
      {
        oldest_in_window: { codecId: 'pg/timestamptz-date@1', nullable: true },
      },
    );
    return rows[0]?.oldest_in_window ?? null;
  }

  async insertAttempt(
    transaction: unknown,
    attempt: InsertPracticeAttemptInput,
  ): Promise<void> {
    const client = transaction as PrismaTransactionClient;
    const inserted = await queryRawRows<{ attempt_id: string }>(
      client,
      INSERT_ATTEMPT_SQL,
      [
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
        attempt.fromEmbedSession,
      ],
      { attempt_id: 'pg/text@1' },
    );
    if (inserted.length > 0) return;
    const existing = await client.orm.public.WritingPracticeAttempt.where({
      attemptId: attempt.attemptId,
    }).first();
    if (
      existing === null ||
      existing.exerciseId !== attempt.exerciseId ||
      existing.environment !== attempt.environment ||
      existing.organizationId !== attempt.organizationId ||
      existing.endUserId !== attempt.endUserId ||
      existing.fromEmbedSession !== attempt.fromEmbedSession ||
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
    const rows = await this.client.orm.public.WritingPracticeAttempt.where(
      (attempt, { fns }) =>
        fns.and(
          attempt.environment.eq(owner.environment),
          attempt.organizationId.eq(owner.organizationId),
          attempt.endUserId.eq(owner.endUserId),
          attempt.exerciseId.eq(exerciseId),
        ),
    )
      .with((query) =>
        after === undefined
          ? undefined
          : query.where((attempt, { fns }) =>
              fns.or(
                attempt.serverReceiptTime.lt(new Date(after.receiptTime)),
                fns.and(
                  attempt.serverReceiptTime.eq(new Date(after.receiptTime)),
                  attempt.attemptId.lt(after.attemptId),
                ),
              ),
            ),
      )
      .orderBy([
        (attempt) => attempt.serverReceiptTime.desc(),
        (attempt) => attempt.attemptId.desc(),
      ])
      .limit(limit)
      .all();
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
    const rows = await this.client.orm.public.WritingPracticeAttempt.where(
      (f, { fns }) =>
        fns.and(
          f.organizationId.eq(subject.organizationId),
          f.endUserId.eq(subject.endUserId),
        ),
    )
      .select('attemptId')
      .limit(limit)
      .all();
    if (rows.length === 0) return 0;
    return this.client.orm.public.WritingPracticeAttempt.where((f) =>
      f.attemptId.in(rows.map((row) => row.attemptId)),
    ).deleteAndCount();
  }

  async countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return await this.client.orm.public.WritingPracticeAttempt.where({
      organizationId: subject.organizationId,
      endUserId: subject.endUserId,
    })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count);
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
