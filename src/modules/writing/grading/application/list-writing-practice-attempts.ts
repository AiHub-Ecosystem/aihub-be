import {
  decodeCursor,
  encodeCursor,
} from '@/common/http/pagination/cursor-codec';
import { parsePageLimit } from '@/common/http/pagination/page-limit';
import { isRecord } from '@/common/is-record';
import type { PracticeAttemptResponseData } from '@/contracts/writing/v2/exercises';
import type {
  StoredPracticeAttempt,
  WritingPracticeAttemptRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export interface ListPracticeAttemptsQuery {
  readonly limit?: string;
  readonly cursor?: string;
}

export interface ListPracticeAttemptsResult {
  readonly attempts: PracticeAttemptResponseData[];
  readonly next_cursor: string | null;
}

interface AttemptCursorPosition {
  readonly receiptTime: string;
  readonly attemptId: string;
}

function isAttemptCursorPosition(
  value: unknown,
): value is AttemptCursorPosition {
  return (
    isRecord(value) &&
    typeof value['receiptTime'] === 'string' &&
    !Number.isNaN(Date.parse(value['receiptTime'])) &&
    typeof value['attemptId'] === 'string' &&
    value['attemptId'].length > 0
  );
}

function attemptResponse(
  attempt: StoredPracticeAttempt,
): PracticeAttemptResponseData {
  const aggregateTenths = attempt.aggregateTenths;
  const verifiedScore =
    attempt.verifiedScore !== null
      ? {
          correct_count: attempt.verifiedScore.correctCount,
          total: attempt.verifiedScore.total,
        }
      : aggregateTenths !== null && aggregateTenths !== undefined
        ? { aggregate: aggregateTenths / 10 }
        : null;
  return {
    attempt_id: attempt.attemptId,
    exercise_id: attempt.exerciseId,
    answers: attempt.answers as PracticeAttemptResponseData['answers'],
    reported_score:
      attempt.reportedScore === null
        ? null
        : {
            correct_count: attempt.reportedScore.correctCount,
            total: attempt.reportedScore.total,
          },
    verified_score: verifiedScore,
    aggregate_tenths: aggregateTenths ?? null,
    grade_verification:
      attempt.gradeVerification === null ||
      attempt.gradeVerification === undefined
        ? null
        : {
            selected_grade_ids: attempt.gradeVerification.selectedGradeIds,
            reasons: attempt.gradeVerification.reasons,
          },
    duration_ms: attempt.durationMs,
    completed_at: attempt.completedAt,
    server_receipt_time: attempt.serverReceiptTime,
    status: attempt.status,
  };
}

/**
 * The retained attempt history (#2415, ADR-0254 decision 21): newest-first by
 * server receipt time, ties broken by attempt ID, scoped to one owner and
 * exercise. A cursor from another owner or exercise fails the scope check.
 */
export class ListWritingPracticeAttempts {
  constructor(
    private readonly snapshots: WritingPracticeExerciseSnapshots,
    private readonly attempts: WritingPracticeAttemptRepositoryPort,
  ) {}

  async execute(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    query: ListPracticeAttemptsQuery,
  ): Promise<ListPracticeAttemptsResult> {
    await this.snapshots.get(owner, exerciseId);
    const limit = parsePageLimit(query.limit, {
      defaultSize: 20,
      maxSize: 200,
    });
    const scope = {
      organizationId: owner.organizationId,
      endUserId: owner.endUserId,
      environment: owner.environment,
      exerciseId,
      kind: 'attempts',
    };
    const after =
      query.cursor === undefined
        ? undefined
        : decodeCursor(query.cursor, scope, isAttemptCursorPosition);
    const rows = await this.attempts.listForExercise(
      owner,
      exerciseId,
      after === undefined
        ? undefined
        : { receiptTime: after.receiptTime, attemptId: after.attemptId },
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      attempts: page.map(attemptResponse),
      next_cursor:
        rows.length > limit && last !== undefined
          ? encodeCursor(
              {
                receiptTime: last.serverReceiptTime,
                attemptId: last.attemptId,
              },
              scope,
            )
          : null,
    };
  }
}
