import { randomUUID } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import {
  type PracticeAttemptResponseData,
  PracticeAttemptResponseDataSchema,
  type PracticeSessionExerciseResponse,
  type SubmitPracticeAttemptRequest,
} from '@/contracts/writing/v2/exercises';
import type { IdempotencyServicePort } from '@/modules/idempotency/application/idempotency-service.port';
import {
  PRACTICE_ATTEMPT_CREATE_OPERATION,
  idempotencyEnvironment,
  resolveIdempotencyKey,
} from '@/modules/idempotency/public/idempotency-operation';
import { answerSha256 } from '@/modules/writing/grading/application/answer-digest';
import { isShortWritingQuestion } from '@/modules/writing/grading/application/stored-exercise-grade';
import type {
  StoredPracticeAttempt,
  WritingPracticeAttemptRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingPracticeGradeRepositoryPort } from '@/modules/writing/grading/application/writing-practice-grade.port';
import {
  SHORT_WRITING_ANSWER_MAX_LENGTH,
  isObjectiveExerciseType,
  scoreObjectiveAttempt,
} from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { verifyShortWritingAttempt } from '@/modules/writing/grading/domain/writing-practice-verification';
import { Value } from '@sinclair/typebox/value';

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

/**
 * The work result before completion: the response minus the receipt time,
 * which only the completion transaction's database clock can stamp.
 */
type PracticeAttemptWorkResult = Omit<
  PracticeAttemptResponseData,
  'server_receipt_time'
> &
  Partial<Pick<PracticeAttemptResponseData, 'server_receipt_time'>>;

/** The published response: the work result with its stamped receipt time. */
function attemptResponse(
  result: PracticeAttemptWorkResult,
): PracticeAttemptResponseData {
  const serverReceiptTime = result.server_receipt_time;
  if (serverReceiptTime === undefined) {
    throw internalError('practice attempt receipt time is missing');
  }
  return { ...result, server_receipt_time: serverReceiptTime };
}

function storedFrom(
  result: PracticeAttemptResponseData,
  owner: WritingPracticeExerciseOwner,
): StoredPracticeAttempt {
  const score =
    result.verified_score !== null && 'correct_count' in result.verified_score
      ? {
          correctCount: result.verified_score.correct_count,
          total: result.verified_score.total,
        }
      : null;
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
    // An aggregate attempt keeps its mean in aggregateTenths only.
    verifiedScore: score,
    ...(result.aggregate_tenths === undefined
      ? {}
      : { aggregateTenths: result.aggregate_tenths }),
    ...(result.grade_verification === undefined
      ? {}
      : {
          gradeVerification:
            result.grade_verification === null
              ? null
              : {
                  selectedGradeIds:
                    result.grade_verification.selected_grade_ids,
                  reasons: result.grade_verification.reasons,
                },
        }),
    durationMs: result.duration_ms,
    completedAt: result.completed_at,
    serverReceiptTime: result.server_receipt_time,
    status: result.status,
  };
}

/** The shared timestamp check for both attempt types. */
function completedAtError(value: string | undefined): string | undefined {
  return value !== undefined && Number.isNaN(Date.parse(value))
    ? 'completed_at'
    : undefined;
}

function answerHashes(
  answers: SubmitPracticeAttemptRequest['answers'],
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const [key, answer] of Object.entries(answers)) {
    if (typeof answer !== 'string') {
      throw invalidRequest(
        undefined,
        { [key]: 'a short-writing answer must be one string' },
        key,
      );
    }
    hashes[key] = answerSha256(answer);
  }
  return hashes;
}

/**
 * One immutable practice attempt (#2412, objective types from #2413,
 * short-writing verification from #2414): verified server-side from the
 * retained exercise snapshot and answer key or stored grades, reported
 * evidence kept separate, and persisted in the same transaction as its
 * completed idempotency record. A replay of the same key and body returns the
 * original attempt without re-dispatch or a second row; the same key with
 * another body conflicts in the idempotency service before any work runs.
 */
export class SubmitWritingPracticeAttempt {
  constructor(
    private readonly idempotency: IdempotencyServicePort,
    private readonly snapshots: WritingPracticeExerciseSnapshots,
    private readonly attempts: WritingPracticeAttemptRepositoryPort,
    private readonly grades: WritingPracticeGradeRepositoryPort,
  ) {}

  async execute(
    input: SubmitPracticeAttemptInput,
  ): Promise<PracticeAttemptResponseData> {
    const { owner, exerciseId, body } = input;
    const idempotencyKey = resolveIdempotencyKey(
      PRACTICE_ATTEMPT_CREATE_OPERATION,
      input.idempotencyKey,
    );
    const snapshot = await this.snapshots.get(owner, exerciseId);
    const execution = await this.idempotency.execute<PracticeAttemptWorkResult>(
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
          const verified = await this.verify(
            result,
            snapshot,
            body,
            owner,
            exerciseId,
            transaction,
          );
          // The boundary is read after the candidate select: under READ
          // COMMITTED each statement takes a new snapshot, so a grade
          // committing between a boundary read and the select would be
          // selected though it committed after the submission. Read last,
          // every visible grade's commit precedes the boundary (ADR-0254
          // decision 16).
          const serverReceiptTime = await this.attempts.now(transaction);
          const response: PracticeAttemptResponseData = {
            ...verified,
            server_receipt_time: serverReceiptTime.toISOString(),
          };
          await this.attempts.insertAttempt(
            transaction,
            storedFrom(response, owner),
          );
          return response;
        },
      },
      async () => {
        const type = snapshot.meta['type'];
        if (type === 'short_writing') {
          for (const row of snapshot.exercise) {
            if (!isShortWritingQuestion(row)) {
              throw internalError('stored short-writing exercise is malformed');
            }
          }
          const known = new Set(
            snapshot.exercise
              .filter(isShortWritingQuestion)
              .map((question) => question.questions_no),
          );
          for (const [key, answer] of Object.entries(body.answers)) {
            if (!/^[1-9]\d*$/.test(key) || !known.has(Number(key))) {
              throw invalidRequest(
                undefined,
                { [`answers.${key}`]: 'invalid submitted answer' },
                `answers.${key}`,
              );
            }
            if (
              typeof answer !== 'string' ||
              answer.length > SHORT_WRITING_ANSWER_MAX_LENGTH
            ) {
              throw invalidRequest(
                undefined,
                { [`answers.${key}`]: 'invalid submitted answer' },
                `answers.${key}`,
              );
            }
          }
          const completedAt = completedAtError(body.completed_at);
          if (completedAt !== undefined) {
            throw invalidRequest(
              undefined,
              { completed_at: 'must be a valid timestamp' },
              completedAt,
            );
          }
          return {
            attempt_id: randomUUID(),
            exercise_id: exerciseId,
            answers: body.answers,
            reported_score: body.reported_score ?? null,
            verified_score: null,
            aggregate_tenths: null,
            grade_verification: { selected_grade_ids: {}, reasons: {} },
            duration_ms: body.duration_ms ?? null,
            completed_at: body.completed_at ?? null,
            status: 'unverified',
          };
        }
        if (!isObjectiveExerciseType(type)) {
          throw invalidRequest(
            undefined,
            { exercise_type: type },
            'attempts are supported only for objective exercises in this release',
          );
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
        const completedAt = completedAtError(body.completed_at);
        if (completedAt !== undefined) {
          throw invalidRequest(
            undefined,
            { completed_at: 'must be a valid timestamp' },
            completedAt,
          );
        }
        return {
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
          status: 'verified',
        };
      },
      (value) => Value.Parse(PracticeAttemptResponseDataSchema, value),
    );
    return attemptResponse(execution.result);
  }

  private async verify(
    attempt: PracticeAttemptWorkResult,
    snapshot: PracticeSessionExerciseResponse,
    body: SubmitPracticeAttemptRequest,
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    transaction: unknown,
  ): Promise<PracticeAttemptWorkResult> {
    if (snapshot.meta.type !== 'short_writing') return attempt;
    const questionNumbers = snapshot.exercise
      .filter(isShortWritingQuestion)
      .map((question) => question.questions_no);
    // The candidate select runs before the boundary read on purpose: see the
    // ordering note in the completion write.
    const candidates = await this.grades.findCandidatesForAttempt(
      owner,
      exerciseId,
      transaction,
    );
    const verification = verifyShortWritingAttempt(
      questionNumbers,
      answerHashes(body.answers),
      candidates,
    );
    return {
      ...attempt,
      aggregate_tenths: verification.aggregateTenths,
      grade_verification: {
        selected_grade_ids: verification.gradeVerification.selectedGradeIds,
        reasons: verification.gradeVerification.reasons,
      },
      status: verification.status,
      verified_score:
        verification.status === 'verified'
          ? { aggregate: verification.aggregateTenths / 10 }
          : null,
    };
  }
}
