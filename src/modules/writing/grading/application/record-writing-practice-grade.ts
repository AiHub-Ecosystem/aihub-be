import { createHash } from 'node:crypto';

import { AppError, internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type StoredExerciseGradeDispatchInput,
  type StoredPracticeGradeProviderResult,
} from '@/contracts/writing/v2/practice-grades';
import { answerSha256 } from '@/modules/writing/grading/application/answer-digest';
import type {
  NewPracticeGrade,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export interface StoredGradeInput {
  readonly owner: WritingPracticeExerciseOwner;
  readonly exerciseId: string;
  readonly questionNo: number;
  readonly userAnswer: string;
  readonly idempotencyKey: string;
}

export interface StoredGradeRecord {
  readonly gradeId: string;
  readonly answerSha256: string;
}

/**
 * The grade ID is stable for one owner, question, exact answer and key. A
 * failed grade is stored under `failureGradeId` instead, so retrying the same
 * key after a failure dispatches again and writes a new success rather than
 * colliding with the failed row (ADR-0254 decision 32).
 */
export function deriveStoredGradeRecord(
  input: StoredGradeInput,
): StoredGradeRecord {
  const identity = JSON.stringify([
    input.owner.environment,
    input.owner.organizationId,
    input.owner.endUserId,
    input.exerciseId,
    input.questionNo,
    input.userAnswer,
    input.idempotencyKey,
  ]);
  return {
    gradeId: createHash('sha256').update(`success:${identity}`).digest('hex'),
    answerSha256: answerSha256(input.userAnswer),
  };
}

/** The ID of the failed grade a retry of the same key must not collide with. */
export function failureGradeId(input: StoredGradeInput): string {
  return createHash('sha256')
    .update(
      `failure:${JSON.stringify([
        input.owner.environment,
        input.owner.organizationId,
        input.owner.endUserId,
        input.exerciseId,
        input.questionNo,
        input.userAnswer,
        input.idempotencyKey,
      ])}`,
    )
    .digest('hex');
}

function succeededGrade(
  input: StoredGradeInput,
  record: StoredGradeRecord,
  result: StoredPracticeGradeProviderResult,
): NewPracticeGrade {
  return {
    ...input.owner,
    gradeId: record.gradeId,
    exerciseId: input.exerciseId,
    questionNo: input.questionNo,
    answerSha256: record.answerSha256,
    outcome: 'succeeded',
    score: result.score,
    feedback: result.feedback,
    errorCode: null,
    errorRetryable: null,
  };
}

function failedGrade(
  input: StoredGradeInput,
  record: StoredGradeRecord,
  error: AppError,
): NewPracticeGrade {
  return {
    ...input.owner,
    gradeId: failureGradeId(input),
    exerciseId: input.exerciseId,
    questionNo: input.questionNo,
    answerSha256: record.answerSha256,
    outcome: 'failed',
    score: null,
    feedback: null,
    errorCode: error.code,
    errorRetryable: error.retryable,
  };
}

/**
 * Whether an error is a provider or dispatch failure, the only kind
 * ADR-0254 decision 15 records as a failed grade. Admission, idempotency
 * and persistence errors never reached a provider response.
 */
export function isProviderFailure(error: unknown): error is AppError {
  return error instanceof AppError && error.code.startsWith('AI_SERVICE_');
}

/**
 * The grade side record of one stored-exercise grade (#2414, ADR-0254
 * decisions 14 to 18): the immutable grade commits in the same transaction as
 * the idempotency completion, and a provider failure still leaves a failed
 * grade with safe structured evidence, without answer or provider text.
 */
export class RecordWritingPracticeGrade {
  constructor(private readonly grades: WritingPracticeGradeRepositoryPort) {}

  /**
   * Runs one stored grade: `prepare` validates the retained exercise and
   * returns the dispatch input, `execute` runs the graded pipeline, and a
   * provider failure is recorded with safe evidence and rethrown. A failure
   * to record it never replaces the original error.
   */
  async run<T>(
    prepare: () => Promise<StoredGradePreparation>,
    execute: (hooks: StoredGradeHooks) => Promise<T>,
  ): Promise<T> {
    let prepared: StoredGradePreparation | undefined;
    const writeGrade = async (transaction: unknown, result: unknown) =>
      this.writeGrade(prepared, transaction, result);
    const hooks: StoredGradeHooks = {
      prepareInput: async () => {
        prepared = await prepare();
        return { input: prepared.dispatchInput };
      },
      completionWrite: (result) => async (transaction: unknown) =>
        writeGrade(transaction, result),
    };
    try {
      return await execute(hooks);
    } catch (error) {
      if (prepared !== undefined && isProviderFailure(error)) {
        await this.recordFailureQuietly(prepared.input, error);
      }
      throw error;
    }
  }

  private async writeGrade(
    prepared: StoredGradePreparation | undefined,
    transaction: unknown,
    result: unknown,
  ): Promise<unknown> {
    if (prepared === undefined) {
      throw internalError('stored grade input is missing');
    }
    const { input } = prepared;
    const graded = requireStoredGradeResult(result);
    const stored = await this.grades.insertGrade(
      transaction,
      succeededGrade(input, deriveStoredGradeRecord(input), graded.data),
    );
    return {
      ...graded,
      data: {
        grade_id: stored.gradeId,
        exercise_id: stored.exerciseId,
        question_no: stored.questionNo,
        score: graded.data.score,
        feedback: graded.data.feedback,
        created_at: stored.createdAt,
        answer_sha256: stored.answerSha256,
        outcome: 'succeeded',
      },
    };
  }

  private async recordFailureQuietly(
    input: StoredGradeInput,
    error: AppError,
  ): Promise<void> {
    try {
      await this.grades.recordFailedGrade(
        failedGrade(input, deriveStoredGradeRecord(input), error),
      );
    } catch {
      // The provider error is the customer's answer; a failed evidence write
      // is recorded by the request log and must not replace it.
    }
  }
}

/** What preparing one stored grade yields: the record and the dispatch input. */
export interface StoredGradePreparation {
  readonly input: StoredGradeInput;
  readonly dispatchInput: StoredExerciseGradeDispatchInput;
}

export interface StoredGradeHooks {
  readonly prepareInput: () => Promise<{
    readonly input: StoredExerciseGradeDispatchInput;
  }>;
  readonly completionWrite: (result: unknown) => CompletionWrite;
}

/** A feature write inside the completion transaction. */
export type CompletionWrite = (transaction: unknown) => Promise<unknown>;

/** The dispatch result a completion write receives, with its grade body. */
export function requireStoredGradeResult(result: unknown): Record<
  string,
  unknown
> & {
  readonly data: StoredPracticeGradeProviderResult;
} {
  if (!isRecord(result) || !isRecord(result['data'])) {
    throw internalError('Writing grade result is malformed');
  }
  const data = result['data'];
  if (
    data['outcome'] !== 'succeeded' ||
    typeof data['score'] !== 'number' ||
    typeof data['feedback'] !== 'string'
  ) {
    throw internalError('Writing grade result is malformed');
  }
  return result as Record<string, unknown> & {
    readonly data: StoredPracticeGradeProviderResult;
  };
}
