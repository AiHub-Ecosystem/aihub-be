import { createHash } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { StoredPracticeGradeProviderResult } from '@/contracts/writing/v2/practice-grades';
import type {
  StoredPracticeGrade,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import { answerSha256 } from '@/modules/writing/grading/domain/writing-practice-attempt';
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

/** The grade ID is stable for one owner, question, exact answer and key. */
export function deriveStoredGradeRecord(
  input: StoredGradeInput,
): StoredGradeRecord {
  return {
    gradeId: createHash('sha256')
      .update(
        JSON.stringify([
          input.owner.environment,
          input.owner.organizationId,
          input.owner.endUserId,
          input.exerciseId,
          input.questionNo,
          input.userAnswer,
          input.idempotencyKey,
        ]),
      )
      .digest('hex'),
    answerSha256: answerSha256(input.userAnswer),
  };
}

function succeededGrade(
  input: StoredGradeInput,
  record: StoredGradeRecord,
  result: StoredPracticeGradeProviderResult,
  createdAt: string,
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
    createdAt,
  };
}

function failedGrade(
  input: StoredGradeInput,
  record: StoredGradeRecord,
  error: unknown,
  createdAt: string,
): StoredPracticeGrade {
  return {
    ...input.owner,
    gradeId: record.gradeId,
    exerciseId: input.exerciseId,
    questionNo: input.questionNo,
    answerSha256: record.answerSha256,
    outcome: 'failed',
    score: null,
    feedback: null,
    errorCode:
      isRecord(error) && typeof error['code'] === 'string'
        ? error['code']
        : 'INTERNAL_ERROR',
    errorRetryable:
      isRecord(error) && typeof error['retryable'] === 'boolean'
        ? error['retryable']
        : false,
    createdAt,
  };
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
   * Writes a successful grade and returns the dispatch result a replay
   * delivers: the original result with its `data` replaced by the grade.
   */
  async succeed(
    transaction: unknown,
    input: StoredGradeInput,
    record: StoredGradeRecord,
    result: Record<string, unknown> & {
      readonly data: StoredPracticeGradeProviderResult;
    },
  ): Promise<Record<string, unknown>> {
    const stored = await this.grades.insertGrade(
      transaction,
      succeededGrade(input, record, result.data, ''),
    );
    return {
      ...result,
      data: {
        grade_id: stored.gradeId,
        exercise_id: stored.exerciseId,
        question_no: stored.questionNo,
        score: result.data.score,
        feedback: result.data.feedback,
        created_at: stored.createdAt,
        answer_sha256: stored.answerSha256,
        outcome: 'succeeded',
      },
    };
  }

  /** Records a failed grade outside a successful completion. */
  async fail(
    input: StoredGradeInput,
    record: StoredGradeRecord,
    error: unknown,
  ): Promise<void> {
    const now = await this.grades.now();
    await this.grades.recordFailedGrade(
      failedGrade(input, record, error, now.toISOString()),
    );
  }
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
