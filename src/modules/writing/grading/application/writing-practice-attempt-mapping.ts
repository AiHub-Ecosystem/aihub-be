import type { PracticeAttemptResponseData } from '@/contracts/writing/v2/exercises';
import type {
  PracticeAttemptRecord,
  PracticeAttemptScore,
} from '@/modules/writing/grading/domain/writing-practice-attempt-record';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

/**
 * The work result before completion: the published response without its
 * receipt time, which only the completion transaction's database clock can
 * stamp (ADR-0254 decision 16). The idempotency seam stores the published
 * response, so this is the shape the work branch produces and completion
 * replaces.
 */
export type PracticeAttemptResponseDraft = Omit<
  PracticeAttemptResponseData,
  'server_receipt_time'
> &
  Partial<Pick<PracticeAttemptResponseData, 'server_receipt_time'>>;

function scoreJson(score: PracticeAttemptScore | null): {
  correct_count: number;
  total: number;
} | null {
  return score === null
    ? null
    : { correct_count: score.correctCount, total: score.total };
}

/** The published response for one recorded attempt. */
export function practiceAttemptResponse(
  record: PracticeAttemptRecord,
): PracticeAttemptResponseData {
  const aggregateTenths = record.aggregateTenths;
  const verifiedScore =
    record.verifiedScore !== null
      ? scoreJson(record.verifiedScore)
      : aggregateTenths !== null && aggregateTenths !== undefined
        ? { aggregate: aggregateTenths / 10 }
        : null;
  return {
    attempt_id: record.attemptId,
    exercise_id: record.exerciseId,
    answers: record.answers as PracticeAttemptResponseData['answers'],
    reported_score: scoreJson(record.reportedScore),
    verified_score: verifiedScore,
    ...(aggregateTenths === undefined
      ? {}
      : { aggregate_tenths: aggregateTenths }),
    ...(record.gradeVerification === undefined
      ? {}
      : {
          grade_verification:
            record.gradeVerification === null
              ? null
              : {
                  selected_grade_ids: record.gradeVerification.selectedGradeIds,
                  reasons: record.gradeVerification.reasons,
                },
        }),
    duration_ms: record.durationMs,
    completed_at: record.completedAt,
    server_receipt_time: record.serverReceiptTime,
    status: record.status,
  };
}

/**
 * The durable record for one completed attempt, built from the response the
 * completion transaction stores. The history reads it back through the same
 * fields, so the response and the record cannot drift.
 */
export function practiceAttemptRecord(
  response: PracticeAttemptResponseData,
  owner: WritingPracticeExerciseOwner,
  fromEmbedSession: boolean,
): PracticeAttemptRecord &
  WritingPracticeExerciseOwner & {
    readonly answersFormat: 'by-question-number';
    readonly fromEmbedSession: boolean;
  } {
  const verified = response.verified_score;
  return {
    ...owner,
    answersFormat: 'by-question-number',
    fromEmbedSession,
    attemptId: response.attempt_id,
    exerciseId: response.exercise_id,
    answers: response.answers,
    reportedScore:
      response.reported_score === null
        ? null
        : {
            correctCount: response.reported_score.correct_count,
            total: response.reported_score.total,
          },
    verifiedScore:
      verified !== null && 'correct_count' in verified
        ? { correctCount: verified.correct_count, total: verified.total }
        : null,
    ...(response.aggregate_tenths === undefined
      ? {}
      : { aggregateTenths: response.aggregate_tenths }),
    ...(response.grade_verification === undefined
      ? {}
      : {
          gradeVerification:
            response.grade_verification === null
              ? null
              : {
                  selectedGradeIds:
                    response.grade_verification.selected_grade_ids,
                  reasons: response.grade_verification.reasons,
                },
        }),
    durationMs: response.duration_ms,
    completedAt: response.completed_at,
    serverReceiptTime: response.server_receipt_time,
    status: response.status,
  };
}
