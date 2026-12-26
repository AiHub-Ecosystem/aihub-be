import { createHash, randomUUID } from 'node:crypto';

import { AppError, internalError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import {
  type PracticeAttemptResponseData,
  PracticeAttemptResponseDataSchema,
  type RetainedWritingExerciseResponse,
  type SubmitPracticeAttemptRequest,
} from '@/contracts/writing/v2/exercises';
import type { IdempotencyServicePort } from '@/modules/idempotency/application/idempotency-service.port';
import {
  EMBED_SESSION_ATTEMPT_CREATE_OPERATION,
  PRACTICE_ATTEMPT_CREATE_OPERATION,
  idempotencyEnvironment,
  resolveIdempotencyKey,
} from '@/modules/idempotency/public/idempotency-operation';
import { answerSha256 } from '@/modules/writing/grading/application/answer-digest';
import { isWritingQuestion } from '@/modules/writing/grading/application/stored-exercise-grade';
import {
  type PracticeAttemptResponseDraft,
  practiceAttemptRecord,
} from '@/modules/writing/grading/application/writing-practice-attempt-mapping';
import type { WritingPracticeAttemptRepositoryPort } from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingPracticeGradeRepositoryPort } from '@/modules/writing/grading/application/writing-practice-grade.port';
import {
  LONG_WRITING_ANSWER_MAX_LENGTH,
  OBJECTIVE_ANSWER_MAX_LENGTH,
  SHORT_WRITING_ANSWER_MAX_LENGTH,
  isObjectiveExerciseType,
  scoreObjectiveAttempt,
} from '@/modules/writing/grading/domain/writing-practice-attempt';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { verifyWritingAttempt } from '@/modules/writing/grading/domain/writing-practice-verification';
import { Value } from '@sinclair/typebox/value';

export const EMBED_SESSION_ATTEMPT_LIMIT = 20;
export const EMBED_SESSION_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1_000;

export interface SubmitPracticeAttemptInput {
  readonly owner: WritingPracticeExerciseOwner;
  readonly exerciseId: string;
  readonly idempotencyKey: string | undefined;
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly deadlineAt: Date;
  readonly timeoutMs: number;
  readonly body: SubmitPracticeAttemptRequest;
  readonly embedSession?: boolean;
}

function scopeEmbedSessionIdempotencyKey(
  exerciseId: string,
  rawKey: string,
): string {
  const digest = createHash('sha256').update(rawKey, 'utf8').digest('hex');
  return `embed:${exerciseId}:${digest}`;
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
        { [key]: 'a Writing answer must be one string' },
        key,
      );
    }
    hashes[key] = answerSha256(answer);
  }
  return hashes;
}

/**
 * Records one immutable practice attempt (#2412, objective types from #2413,
 * Writing verification from #2414 and #2503). The work branch scores
 * objective types or passes Writing through; the completion transaction
 * verifies Writing against stored grades, reads the boundary clock last,
 * stamps the server receipt time, and stores the attempt with its completed
 * idempotency record (ADR-0254 decisions 16 and 18). The ordering lives here,
 * not at the call site: a replay of the same key and body returns the original
 * attempt without re-dispatch or a second row.
 */
export class WritingPracticeAttemptRecorder {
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
    const embedSession = input.embedSession === true;
    const operation = embedSession
      ? EMBED_SESSION_ATTEMPT_CREATE_OPERATION
      : PRACTICE_ATTEMPT_CREATE_OPERATION;
    const rawIdempotencyKey = resolveIdempotencyKey(
      operation,
      input.idempotencyKey,
    );
    const idempotencyKey =
      embedSession && rawIdempotencyKey !== undefined
        ? scopeEmbedSessionIdempotencyKey(exerciseId, rawIdempotencyKey)
        : rawIdempotencyKey;
    const snapshot = await this.snapshots.get(owner, exerciseId);
    if (embedSession && !isObjectiveExerciseType(snapshot.meta.type)) {
      throw new AppError({
        code: 'NOT_FOUND',
        message: 'Writing practice exercise was not found',
        retryable: false,
      });
    }
    const execution =
      await this.idempotency.execute<PracticeAttemptResponseDraft>(
        {
          organizationId: owner.organizationId,
          operation,
          environment: idempotencyEnvironment(owner.environment),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          actorId: owner.endUserId,
          requestBody: { exercise_id: exerciseId, ...body },
          requestId: input.requestId,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          deadlineAt: input.deadlineAt,
          completionWrite: (result) => async (transaction: unknown) => {
            if (embedSession) {
              const locked = await this.attempts.lockExerciseForSessionAttempt(
                transaction,
                owner,
                exerciseId,
              );
              if (!locked) {
                throw new AppError({
                  code: 'NOT_FOUND',
                  message: 'Writing practice exercise was not found',
                  retryable: false,
                });
              }
            }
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
            if (embedSession) {
              const window = await this.attempts.countSessionAttemptsSince(
                transaction,
                exerciseId,
                new Date(
                  serverReceiptTime.getTime() - EMBED_SESSION_ATTEMPT_WINDOW_MS,
                ),
                EMBED_SESSION_ATTEMPT_LIMIT,
              );
              if (window.count >= EMBED_SESSION_ATTEMPT_LIMIT) {
                const retryAfterMs =
                  window.oldestInWindow === null
                    ? EMBED_SESSION_ATTEMPT_WINDOW_MS
                    : Math.max(
                        1,
                        Math.ceil(
                          window.oldestInWindow.getTime() +
                            EMBED_SESSION_ATTEMPT_WINDOW_MS -
                            serverReceiptTime.getTime(),
                        ),
                      );
                recordRejected('rate_limit');
                throw new AppError({
                  code: 'RATE_LIMITED',
                  message: 'Writing embed session attempt limit exceeded',
                  retryable: true,
                  retryAfterMs,
                });
              }
            }
            const response: PracticeAttemptResponseData = {
              ...verified,
              server_receipt_time: serverReceiptTime.toISOString(),
            };
            await this.attempts.insertAttempt(
              transaction,
              practiceAttemptRecord(response, owner, embedSession),
            );
            return response;
          },
        },
        async () => await this.work(snapshot, body, exerciseId),
        (value) => Value.Parse(PracticeAttemptResponseDataSchema, value),
      );
    return this.withReceiptTime(execution.result);
  }

  /** The work branch: score what the snapshot allows, before completion. */
  private async work(
    snapshot: RetainedWritingExerciseResponse,
    body: SubmitPracticeAttemptRequest,
    exerciseId: string,
  ): Promise<PracticeAttemptResponseDraft> {
    const type = snapshot.meta['type'];
    if (type === 'short_writing' || type === 'long_writing') {
      for (const row of snapshot.exercise) {
        if (!isWritingQuestion(row)) {
          throw internalError('stored Writing exercise is malformed');
        }
      }
      const answerLimit =
        type === 'long_writing'
          ? LONG_WRITING_ANSWER_MAX_LENGTH
          : SHORT_WRITING_ANSWER_MAX_LENGTH;
      const known = new Set(
        snapshot.exercise
          .filter(isWritingQuestion)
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
        if (typeof answer !== 'string' || answer.length > answerLimit) {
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
    for (const [key, answer] of Object.entries(body.answers)) {
      if (
        typeof answer === 'string' &&
        answer.length > OBJECTIVE_ANSWER_MAX_LENGTH
      ) {
        throw invalidRequest(
          undefined,
          { [`answers.${key}`]: 'invalid submitted answer' },
          `answers.${key}`,
        );
      }
    }
    // The creation adapter validated the exercise before the snapshot was
    // stored; the scoring function re-checks the retained key anyway because
    // it is the only authority for the verified score.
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
  }

  /** Writing verification against grades visible to the transaction. */
  private async verify(
    attempt: PracticeAttemptResponseDraft,
    snapshot: RetainedWritingExerciseResponse,
    body: SubmitPracticeAttemptRequest,
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    transaction: unknown,
  ): Promise<PracticeAttemptResponseDraft> {
    if (
      snapshot.meta.type !== 'short_writing' &&
      snapshot.meta.type !== 'long_writing'
    )
      return attempt;
    const questionNumbers = snapshot.exercise
      .filter(isWritingQuestion)
      .map((question) => question.questions_no);
    // The candidate select runs before the boundary read on purpose: see the
    // ordering note in the completion write.
    const candidates = await this.grades.findCandidatesForAttempt(
      owner,
      exerciseId,
      transaction,
    );
    const verification = verifyWritingAttempt(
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

  /** A stored or replayed result must carry the receipt time. */
  private withReceiptTime(
    result: PracticeAttemptResponseDraft,
  ): PracticeAttemptResponseData {
    if (result.server_receipt_time === undefined) {
      throw internalError('practice attempt receipt time is missing');
    }
    return {
      ...result,
      server_receipt_time: result.server_receipt_time,
    };
  }
}
