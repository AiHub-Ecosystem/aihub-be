import { createHash, randomUUID } from 'node:crypto';

import { AppError, internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type StoredExerciseGradeDispatchInput,
  type StoredPracticeGradeProviderResult,
} from '@/contracts/writing/v2/practice-grades';
import type { CompletionWriteFor } from '@/modules/idempotency/application/idempotency-repository.port';
import { answerSha256 } from '@/modules/writing/grading/application/answer-digest';
import { resolveStoredExerciseGradeInput } from '@/modules/writing/grading/application/stored-exercise-grade';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type {
  StoredPracticeGrade,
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

/** One parsed grade request, already scoped to its owner and exercise. */
export interface StoredGradeRequest {
  readonly owner: WritingPracticeExerciseOwner;
  readonly exerciseId: string;
  readonly questionNo: number;
  readonly userAnswer: string;
  readonly idempotencyKey: string;
}

/** The tuple one idempotency key and request identify. */
function gradeIdentity(input: StoredGradeInput): string {
  return JSON.stringify([
    input.owner.environment,
    input.owner.organizationId,
    input.owner.endUserId,
    input.exerciseId,
    input.questionNo,
    input.userAnswer,
    input.idempotencyKey,
  ]);
}

/**
 * The success grade ID is stable for one owner, question, exact answer and
 * key, so a same-key retry replays the stored grade.
 */
function deriveStoredGradeRecord(input: StoredGradeInput): StoredGradeRecord {
  return {
    gradeId: createHash('sha256')
      .update(`success:${gradeIdentity(input)}`)
      .digest('hex'),
    answerSha256: answerSha256(input.userAnswer),
  };
}

function succeededGrade(
  input: StoredGradeInput,
  record: StoredGradeRecord,
  result: StoredPracticeGradeProviderResult,
): StoredPracticeGrade {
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
): StoredPracticeGrade {
  return {
    ...input.owner,
    // A fresh ID per failure: failures are never replayed, and a retry
    // after a failure must keep both records' evidence (ADR-0254 d32).
    gradeId: randomUUID(),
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
  constructor(
    private readonly grades: WritingPracticeGradeRepositoryPort,
    private readonly snapshots: WritingPracticeExerciseSnapshots,
  ) {}

  /**
   * Runs one stored grade: the retained exercise is validated and the grade
   * record derived once, `execute` runs the graded pipeline with that
   * preparation and its completion write, and a provider failure is recorded
   * with safe evidence and rethrown. A failure to record it never replaces
   * the original error.
   */
  async run<T>(
    request: StoredGradeRequest,
    execute: (
      prepared: StoredGradePreparation,
      completionWrite: CompletionWriteFor,
    ) => Promise<T>,
  ): Promise<T> {
    const gradeRequest = await resolveStoredExerciseGradeInput(
      this.snapshots,
      request.owner,
      request.exerciseId,
      {
        question_no: request.questionNo,
        user_answer: request.userAnswer,
      },
    );
    const input: StoredGradeInput = {
      owner: request.owner,
      exerciseId: request.exerciseId,
      questionNo: request.questionNo,
      userAnswer: request.userAnswer,
      idempotencyKey: request.idempotencyKey,
    };
    const record = deriveStoredGradeRecord(input);
    const prepared: StoredGradePreparation = {
      input,
      record,
      dispatchInput: {
        exercise_id: request.exerciseId,
        question_no: request.questionNo,
        user_answer: request.userAnswer,
        grade_request: gradeRequest,
        grade_id: record.gradeId,
        answer_sha256: record.answerSha256,
      },
    };
    const completionWrite: CompletionWriteFor =
      (result) => async (transaction) =>
        this.writeGrade(prepared, transaction, result);
    try {
      return await execute(prepared, completionWrite);
    } catch (error) {
      if (isProviderFailure(error)) {
        await this.recordFailureQuietly(input, record, error);
      }
      throw error;
    }
  }

  private async writeGrade(
    prepared: StoredGradePreparation,
    transaction: unknown,
    result: unknown,
  ): Promise<unknown> {
    const { input } = prepared;
    const graded = requireStoredGradeResult(result);
    const stored = await this.grades.insertGrade(
      transaction,
      succeededGrade(input, prepared.record, graded.data),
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
    record: StoredGradeRecord,
    error: AppError,
  ): Promise<void> {
    try {
      await this.grades.recordFailedGrade(failedGrade(input, record, error));
    } catch {
      // The provider error is the customer's answer; a failed evidence write
      // is recorded by the request log and must not replace it.
    }
  }
}

/** What preparing one stored grade yields: the record and the dispatch input. */
export interface StoredGradePreparation {
  readonly input: StoredGradeInput;
  readonly record: StoredGradeRecord;
  readonly dispatchInput: StoredExerciseGradeDispatchInput;
}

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
