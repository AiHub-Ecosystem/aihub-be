import { createHash, randomUUID } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { isRecord } from '@/common/is-record';
import type {
  PracticeAttemptResponseData,
  SubmitPracticeAttemptRequest,
} from '@/contracts/writing/v2/exercises';
import type { IdempotencyServicePort } from '@/modules/idempotency/application/idempotency-service.port';
import {
  PRACTICE_ATTEMPT_CREATE_OPERATION,
  idempotencyEnvironment,
  resolveIdempotencyKey,
} from '@/modules/idempotency/public/idempotency-operation';
import type {
  StoredPracticeAttempt,
  WritingPracticeAttemptRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingPracticeGradeRepositoryPort } from '@/modules/writing/grading/application/writing-practice-grade.port';
import {
  type GapFillingQuestion,
  type ShortWritingQuestion,
  gapFillingAnswerError,
  isObjectiveExerciseType,
  scoreObjectiveAttempt,
  scoreGapFillingAttempt,
  shortWritingAnswerError,
} from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { verifyShortWritingAttempt } from '@/modules/writing/grading/domain/writing-practice-verification';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface SubmitPracticeAttemptInput {
  readonly owner: WritingPracticeExerciseOwner;
  readonly exerciseId: string;
  readonly idempotencyKey: string | undefined;
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly deadlineAt: Date;
  readonly timeoutMs: number;
  readonly body: SubmitPracticeAttemptRequest;
}

function storedFrom(
  result: PracticeAttemptResponseData,
  owner: WritingPracticeExerciseOwner,
): StoredPracticeAttempt {
  return {
    ...owner,
    attemptId: result.attempt_id,
    exerciseId: result.exercise_id,
    answersFormat: 'by-question-number',
    answers: result.answers,
    reportedScore:
      result.reported_score === null
        ? null
        : {
            correctCount: result.reported_score.correct_count,
            total: result.reported_score.total,
          },
    verifiedScore:
      result.verified_score === null
        ? null
        : 'correct_count' in result.verified_score
          ? {
              correctCount: result.verified_score.correct_count,
              total: result.verified_score.total,
            }
          : {
              correctCount: Math.round(result.verified_score.aggregate * 10),
              total: 10,
            },
    aggregateTenths: result.aggregate_tenths,
    gradeVerification:
      result.grade_verification === null
        ? null
        : {
            selectedGradeIds: result.grade_verification.selected_grade_ids,
            reasons: result.grade_verification.reasons,
          },
    durationMs: result.duration_ms,
    completedAt: result.completed_at,
    serverReceiptTime: result.server_receipt_time,
    status: result.status,
  };
}

/**
 * One immutable objective attempt (#2412, extended to every objective type by
 * #2413): verified server-side from the retained exercise snapshot and answer
 * key, reported evidence kept separate, and persisted in the same transaction
 * as its completed idempotency record. A replay of the same key and body
 * returns the original attempt without re-dispatch or a second row; the same
 * key with another body conflicts in the idempotency service before any work
 * runs.
 */
export class SubmitWritingPracticeAttempt {
  constructor(
    private readonly idempotency: IdempotencyServicePort,
    private readonly snapshots: WritingPracticeExerciseSnapshots,
    private readonly attempts: WritingPracticeAttemptRepositoryPort,
    private readonly grades: WritingPracticeGradeRepositoryPort,
    private readonly clock: () => Date,
  ) {}

  async execute(
    input: SubmitPracticeAttemptInput,
  ): Promise<PracticeAttemptResponseData> {
    const { owner, exerciseId, body } = input;
    const idempotencyKey = resolveIdempotencyKey(
      PRACTICE_ATTEMPT_CREATE_OPERATION,
      input.idempotencyKey,
    );
    const grades = this.grades;
    const clock = this.clock;
    let attempt: PracticeAttemptResponseData | undefined;
    let shortWriting:
      | {
          readonly questions: readonly ShortWritingQuestion[];
          readonly answerHashes: Readonly<Record<string, string>>;
          readonly boundary: Date;
        }
      | undefined;
    const execution =
      await this.idempotency.execute<PracticeAttemptResponseData>(
        {
          organizationId: owner.organizationId,
          operation: PRACTICE_ATTEMPT_CREATE_OPERATION,
          environment: idempotencyEnvironment(owner.environment),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          actorId: owner.endUserId,
          requestBody: { exercise_id: exerciseId, ...body },
          requestId: input.requestId,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          deadlineAt: input.deadlineAt,
          completionWrite: (result) => async (transaction: unknown) => {
            if (!isRecord(result)) {
              throw internalError('practice attempt result is malformed');
            }
            if (shortWriting !== undefined) {
              const candidates = await grades.findCandidatesForAttempt(
                owner,
                exerciseId,
                shortWriting.boundary,
                transaction,
              );
              const verification = verifyShortWritingAttempt(
                shortWriting.questions.map((question) => question.questions_no),
                shortWriting.answerHashes,
                shortWriting.boundary,
                candidates,
              );
              attempt =
                verification.status === 'verified'
                  ? {
                      ...(result as PracticeAttemptResponseData),
                      verified_score: {
                        aggregate: verification.aggregateTenths / 10,
                      },
                      aggregate_tenths: verification.aggregateTenths,
                      grade_verification: {
                        selected_grade_ids:
                          verification.gradeVerification.selectedGradeIds,
                        reasons: verification.gradeVerification.reasons,
                      },
                      status: 'verified',
                    }
                  : {
                      ...(result as PracticeAttemptResponseData),
                      verified_score: null,
                      aggregate_tenths: null,
                      grade_verification: {
                        selected_grade_ids:
                          verification.gradeVerification.selectedGradeIds,
                        reasons: verification.gradeVerification.reasons,
                      },
                      status: 'unverified',
                    };
            }
            if (attempt === undefined) {
              throw internalError('practice attempt result is missing');
            }
            await this.attempts.insertAttempt(
              transaction,
              storedFrom(attempt, owner),
            );
            return attempt;
          },
        },
      },
      async () => {
        const snapshot = await this.snapshots.get(owner, exerciseId);
        const type = snapshot.meta['type'];
        if (type === 'short_writing') {
          const questions =
            snapshot.exercise as unknown as GapFillingQuestion[];
          const errorPath = gapFillingAnswerError(questions, body.answers);
          if (errorPath !== undefined) {
            throw invalidRequest(
              undefined,
              { [errorPath]: 'invalid submitted answer' },
              errorPath,
            );
          }
          if (
            body.completed_at !== undefined &&
            Number.isNaN(Date.parse(body.completed_at))
          ) {
            throw invalidRequest(
              undefined,
              { completed_at: 'must be a valid timestamp' },
              'completed_at',
            );
          }
          const verified = scoreGapFillingAttempt(questions, body.answers);
          attempt = {
            attempt_id: randomUUID(),
            exercise_id: exerciseId,
            answers: body.answers,
            reported_score: body.reported_score ?? null,
            verified_score: {
              correct_count: verified.correctCount,
              total: verified.total,
            },
            aggregate_tenths: null,
            grade_verification: null,
            duration_ms: body.duration_ms ?? null,
            completed_at: body.completed_at ?? null,
            server_receipt_time: serverReceiptTime.toISOString(),
            grade_verification: {
              selected_grade_ids:
                verification.gradeVerification.selectedGradeIds,
              reasons: verification.gradeVerification.reasons,
            },
          };
          return verification.status === 'verified'
            ? {
                ...common,
                verified_score: {
                  correct_count: verification.aggregateTenths,
                  total: 10,
                },
                aggregate_tenths: verification.aggregateTenths,
                status: 'verified',
              }
            : {
                ...common,
                verified_score: null,
                aggregate_tenths: null,
                status: 'unverified',
              };
        }
        if (snapshot.meta.type !== 'gap_filling') {
          throw invalidRequest(
            undefined,
            { exercise_type: type },
            'attempts are supported only for objective exercises in this release',
          );
        }
        if (!isObjectiveExerciseType(type)) {
          throw internalError('stored practice exercise has no objective type');
        }
        // The creation adapter validated the exercise before the snapshot
        // was stored; the scoring function re-checks the retained key anyway
        // because it is the only authority for the verified score.
        const outcome = scoreObjectiveAttempt(
          type,
          snapshot.exercise,
          body.answers,
        );
        if (outcome.kind === 'invalid_key') {
          throw internalError(
            `the retained practice answer key cannot grade: ${outcome.reason}`,
          );
        }
        if (outcome.kind === 'invalid') {
          throw invalidRequest(
            undefined,
            { [outcome.path]: 'invalid submitted answer' },
            outcome.path,
          );
        }
        if (
          body.completed_at !== undefined &&
          Number.isNaN(Date.parse(body.completed_at))
        ) {
          throw invalidRequest(
            undefined,
            { completed_at: 'must be a valid timestamp' },
            'completed_at',
          );
        }
        const attempt: PracticeAttemptResponseData = {
          attempt_id: randomUUID(),
          exercise_id: exerciseId,
          answers: body.answers,
          reported_score: body.reported_score ?? null,
          verified_score: {
            correct_count: outcome.score.correctCount,
            total: outcome.score.total,
          },
          aggregate_tenths: null,
          grade_verification: null,
          duration_ms: body.duration_ms ?? null,
          completed_at: body.completed_at ?? null,
          server_receipt_time: clock().toISOString(),
          status: 'verified',
        };
        return attempt;
      },
      (value) => {
        if (!isRecord(value) || typeof value['attempt_id'] !== 'string') {
          throw internalError('stored practice attempt is malformed');
        }
        return value as PracticeAttemptResponseData;
      },
    );
    return execution.result;
  }
}
