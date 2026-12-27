import { randomUUID } from 'node:crypto';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError, internalError } from '@/common/errors/app-error';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import type { StoredExerciseGradeDispatchInput } from '@/contracts/writing/v2/practice-grades';
import type { GradedResultHooks } from '@/modules/gateway/public/graded-pipeline';
import { resolveIdempotencyKey } from '@/modules/idempotency/public/idempotency-key';
import {
  EMBED_SESSION_GRADE_LIMIT,
  EMBED_SESSION_GRADE_WINDOW_MS,
  type WritingEmbedGradeReservationRepositoryPort,
  embedSessionGradeLeaseMs,
} from '@/modules/writing/grading/application/embed-session/writing-embed-grade-reservation.port';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import type { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import {
  type RecordWritingPracticeGrade,
  requireStoredGradeResult,
} from '@/modules/writing/grading/application/record-writing-practice-grade';
import { scopeEmbedSessionIdempotencyKey } from '@/modules/writing/grading/application/writing-practice-attempt-recorder';

const STORED_GRADE = 'writing.practiceExercises.grades.create' as const;

export interface ExecuteEmbedSessionGradeInput {
  readonly session: WritingEmbedSession;
  readonly idempotencyKey: string | readonly string[] | undefined;
  readonly questionNo: number;
  readonly userAnswer: string;
}

/**
 * Coordinates one Writing embed-session grade (#2596, ADR-0283 decisions 9-13):
 * scopes the browser's Idempotency-Key under the exercise, reserves a rolling
 * 24-hour per-question slot immediately before dispatch (so replays and
 * admission refusals consume no slot), consumes it atomically with the grade
 * and idempotency completion, and releases it on any unbilled failure.
 */
export class WritingEmbedSessionGrades {
  private readonly leaseMs = embedSessionGradeLeaseMs(
    OPERATION_CATALOG[STORED_GRADE].timeoutMs,
  );

  constructor(
    private readonly sessions: WritingEmbedSessions,
    private readonly practiceGradeRecords: RecordWritingPracticeGrade,
    private readonly reservations: WritingEmbedGradeReservationRepositoryPort,
  ) {}

  async execute<T>(
    input: ExecuteEmbedSessionGradeInput,
    dispatch: (
      scopedIdempotencyKey: string,
      dispatchInput: StoredExerciseGradeDispatchInput,
      resultHooks: GradedResultHooks,
    ) => Promise<T>,
  ): Promise<T> {
    const rawKey = resolveIdempotencyKey(STORED_GRADE, input.idempotencyKey);
    if (rawKey === undefined) {
      throw internalError('Writing embed grade idempotency key is missing');
    }
    const scopedKey = scopeEmbedSessionIdempotencyKey(
      input.session.exerciseId,
      rawKey,
    );
    const owner = {
      environment: input.session.environment,
      organizationId: input.session.organizationId,
      endUserId: input.session.endUserId,
    };
    let reservedId: string | undefined;

    try {
      return await this.practiceGradeRecords.run(
        {
          owner,
          exerciseId: input.session.exerciseId,
          questionNo: input.questionNo,
          userAnswer: input.userAnswer,
          idempotencyKey: scopedKey,
        },
        async (dispatchInput, completionWrite) =>
          dispatch(scopedKey, dispatchInput, {
            beforeDispatch: async () => {
              const reservation = await this.reservations.reserve({
                reservationId: randomUUID(),
                owner,
                exerciseId: input.session.exerciseId,
                questionNo: dispatchInput.question_no,
                limit: EMBED_SESSION_GRADE_LIMIT,
                windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
                leaseMs: this.leaseMs,
              });
              if (reservation.kind === 'not_found') {
                throw this.sessions.unauthorizedSession();
              }
              if (reservation.kind === 'limit_exceeded') {
                recordRejected('rate_limit');
                throw new AppError({
                  code: 'RATE_LIMITED',
                  message: 'Writing embed session grade limit exceeded',
                  retryable: true,
                  retryAfterMs: reservation.retryAfterMs,
                });
              }
              reservedId = reservation.reservationId;
              return async () => {
                await this.reservations.release(reservation.reservationId);
              };
            },
            beforeResultStored: async (result) => {
              // Validate the provider payload before completion starts so a
              // malformed 200 fails inside dispatch and releases its slot.
              requireStoredGradeResult(result);
            },
            completionWrite,
          }),
        {
          onGradeCommitted: async (transaction) => {
            if (reservedId === undefined) {
              throw internalError(
                'Writing embed grade reservation is missing at commit',
              );
            }
            await this.reservations.consume(transaction, reservedId);
          },
        },
      );
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') {
        throw this.sessions.unauthorizedSession();
      }
      throw error;
    }
  }
}
