import { AppError, internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type { PracticeSessionExerciseResponse } from '@/contracts/writing/v2/exercises';
import {
  type WritingPracticeExerciseOwner,
  isWritingPracticeExerciseId,
} from '@/modules/writing/grading/domain/writing-practice-exercise';
import {
  deriveWritingPracticeExerciseId,
  practiceExerciseContentEqual,
} from './writing-practice-exercise-identity';
import type {
  WritingPracticeExerciseRepositoryPort,
  WritingPracticeExerciseSnapshot,
} from './writing-practice-exercise.port';

export interface PracticeExerciseData {
  readonly meta: Record<string, unknown>;
  readonly exercise: readonly unknown[];
  readonly planned_types: readonly unknown[];
}

function practiceExerciseData(result: unknown): PracticeExerciseData {
  if (!isRecord(result) || !isRecord(result['data'])) {
    throw internalError('practice exercise result is malformed');
  }
  const data = result['data'];
  const meta = data['meta'];
  const exercise = data['exercise'];
  const plannedTypes = data['planned_types'];
  if (
    !isRecord(meta) ||
    !Array.isArray(exercise) ||
    !Array.isArray(plannedTypes)
  ) {
    throw internalError('practice exercise result is malformed');
  }
  return {
    meta,
    exercise,
    planned_types: plannedTypes,
  };
}

/**
 * The snapshot hooks for one practice-session creation (ADR-0254 decisions 3,
 * 7 and 8): assign the derived `exercise_id`, refuse a provider response that
 * diverges from the stored snapshot, and describe the row the idempotency
 * completion must write in the same transaction.
 */
export interface WritingPracticeExerciseHooks {
  readonly beforeResultStored: (result: unknown) => Promise<void>;
  readonly completionWrite: (
    result: unknown,
  ) => (transaction: unknown) => Promise<void>;
}

export class WritingPracticeExerciseSnapshots {
  constructor(
    private readonly repository: WritingPracticeExerciseRepositoryPort,
  ) {}

  hooksFor(
    owner: WritingPracticeExerciseOwner,
    input: { readonly session_id: string; readonly exercise_index: number },
  ): WritingPracticeExerciseHooks {
    const sessionId = input.session_id.toLowerCase();
    const exerciseIndex = input.exercise_index;
    const exerciseId = deriveWritingPracticeExerciseId(
      owner,
      sessionId,
      exerciseIndex,
    );
    return {
      beforeResultStored: async (result: unknown): Promise<void> => {
        const data = practiceExerciseData(result);
        data.meta['exercise_id'] = exerciseId;
        const existing = await this.repository.findByOwnerAndSessionIndex(
          owner,
          sessionId,
          exerciseIndex,
        );
        if (
          existing !== undefined &&
          !practiceExerciseContentEqual(existing, {
            meta: data.meta,
            exercise: data.exercise,
            plannedTypes: data.planned_types,
          })
        ) {
          throw new AppError({
            code: 'AI_SERVICE_CONTRACT_VIOLATION',
            message: 'AI service returned an unexpected response shape',
            retryable: false,
            diagnostic:
              'the provider returned a different practice exercise for the same session and index',
          });
        }
      },
      completionWrite:
        (result: unknown) =>
        async (transaction: unknown): Promise<void> => {
          const data = practiceExerciseData(result);
          const snapshot: WritingPracticeExerciseSnapshot = {
            ...owner,
            exerciseId,
            sessionId,
            exerciseIndex,
            meta: data.meta,
            exercise: data.exercise,
            plannedTypes: data.planned_types,
          };
          await this.repository.insertSnapshot(transaction, snapshot);
        },
    };
  }

  async get(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<PracticeSessionExerciseResponse> {
    const snapshot = isWritingPracticeExerciseId(exerciseId)
      ? await this.repository.findByIdForOwner(owner, exerciseId)
      : undefined;
    if (snapshot === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        message: 'Writing practice exercise was not found',
        retryable: false,
      });
    }
    // The snapshot was validated by the creation adapter before it was
    // stored; the JSONB columns only ever hold that validated shape.
    return {
      meta: snapshot.meta,
      exercise: snapshot.exercise,
      planned_types: snapshot.plannedTypes,
    } as unknown as PracticeSessionExerciseResponse;
  }
}

export const WRITING_PRACTICE_EXERCISE_SNAPSHOTS = Symbol(
  'WRITING_PRACTICE_EXERCISE_SNAPSHOTS',
);
