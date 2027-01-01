import { randomUUID } from 'node:crypto';

import { AppError, internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { withStageSpan } from '@/common/observability/tracing/with-stage-span';
import {
  MICRO_EXERCISE_RESPONSE_SCHEMAS,
  type RetainedWritingExerciseResponse,
} from '@/contracts/writing/v2/exercises';
import type { RetainedStandaloneMicroExerciseResponse } from '@/contracts/writing/v2/standalone-micro-exercise';
import {
  type WritingPracticeExerciseOwner,
  isWritingPracticeExerciseId,
} from '@/modules/writing/grading/domain/writing-practice-exercise';
import { practiceExerciseContentEqual } from './writing-practice-exercise-identity';
import type {
  WritingPracticeExerciseRepositoryPort,
  WritingPracticeExerciseSnapshot,
} from './writing-practice-exercise.port';

export interface PracticeExerciseData {
  readonly meta: Record<string, unknown>;
  readonly exercise: readonly unknown[];
  readonly planned_types: readonly unknown[];
}

interface StandaloneWritingExerciseData {
  readonly meta: Record<string, unknown>;
  readonly exercise: readonly unknown[];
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

function standaloneExerciseData(
  result: unknown,
): StandaloneWritingExerciseData {
  if (!isRecord(result) || !isRecord(result['data'])) {
    throw internalError('standalone Writing exercise result is malformed');
  }
  const { meta, exercise } = result['data'];
  if (!isRecord(meta) || !Array.isArray(exercise)) {
    throw internalError('standalone Writing exercise result is malformed');
  }
  return { meta, exercise };
}

function isMicroExerciseType(
  value: unknown,
): value is keyof typeof MICRO_EXERCISE_RESPONSE_SCHEMAS {
  return (
    typeof value === 'string' &&
    Object.hasOwn(MICRO_EXERCISE_RESPONSE_SCHEMAS, value)
  );
}

function standaloneMicroExerciseData(
  result: unknown,
): StandaloneWritingExerciseData {
  const data = standaloneExerciseData(result);
  const type = data.meta['type'];
  if (!isMicroExerciseType(type)) {
    throw internalError('standalone micro exercise result is malformed');
  }
  return data;
}

/**
 * The snapshot hooks for one practice-session creation (ADR-0254 decisions 3,
 * 7 and 8, as amended by #2462): assign the drawn `exercise_id`, refuse a
 * provider response that diverges from the stored snapshot, and describe the
 * row the idempotency completion must write in the same transaction.
 *
 * The id is drawn, not derived from the owner/session/index tuple: a hash of
 * API-key-derived values reads as a password hash to CodeQL, and nothing needs
 * it recomputed -- a reopen names the stored id, and a concurrent completion
 * finds the row through the owner-session unique constraint. The first
 * request stores its UUID; a concurrent one inserts nothing, finds that row in
 * the same transaction, and both answer with the stored id.
 */
export interface WritingPracticeExerciseHooks {
  readonly beforeResultStored: (result: unknown) => Promise<void>;
  readonly completionWrite: (
    result: unknown,
  ) => (transaction: unknown) => Promise<unknown>;
}

async function withSnapshotStage<T>(
  hook: 'before_result_stored' | 'completion_write',
  work: () => Promise<T>,
): Promise<T> {
  return withStageSpan(
    'graded.writing.practice_snapshot',
    { 'aihub.writing_hook': hook },
    work,
  );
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
    let exerciseId: string | undefined;
    return {
      beforeResultStored: async (result: unknown): Promise<void> =>
        withSnapshotStage('before_result_stored', async () => {
          const existing = await this.repository.findByOwnerAndSessionIndex(
            owner,
            sessionId,
            exerciseIndex,
          );
          exerciseId = existing?.exerciseId ?? randomUUID();
          const data = practiceExerciseData(result);
          data.meta['exercise_id'] = exerciseId;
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
        }),
      completionWrite:
        (result: unknown) =>
        async (transaction: unknown): Promise<unknown> =>
          withSnapshotStage('completion_write', async () => {
            if (exerciseId === undefined) {
              throw internalError('practice exercise id was not assigned');
            }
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
            const storedId = await this.repository.insertSnapshot(
              transaction,
              snapshot,
            );
            // The stored body is what a replay serves, so it carries the id the
            // row actually holds, not the one this request drew.
            data.meta['exercise_id'] = storedId;
            return result;
          }),
    };
  }

  hooksForStandalone(
    owner: WritingPracticeExerciseOwner,
  ): WritingPracticeExerciseHooks {
    return this.hooksForStandaloneData(
      owner,
      standaloneExerciseData,
      'standalone Writing exercise id was not assigned',
    );
  }

  hooksForStandaloneMicro(
    owner: WritingPracticeExerciseOwner,
  ): WritingPracticeExerciseHooks {
    return this.hooksForStandaloneData(
      owner,
      standaloneMicroExerciseData,
      'standalone micro exercise id was not assigned',
    );
  }

  private hooksForStandaloneData(
    owner: WritingPracticeExerciseOwner,
    exerciseData: (result: unknown) => StandaloneWritingExerciseData,
    missingIdMessage: string,
  ): WritingPracticeExerciseHooks {
    let exerciseId: string | undefined;
    return {
      beforeResultStored: async (result: unknown): Promise<void> =>
        withSnapshotStage('before_result_stored', async () => {
          exerciseId = randomUUID();
          exerciseData(result).meta['exercise_id'] = exerciseId;
        }),
      completionWrite:
        (result: unknown) =>
        async (transaction: unknown): Promise<unknown> =>
          withSnapshotStage('completion_write', async () => {
            if (exerciseId === undefined) {
              throw internalError(missingIdMessage);
            }
            const data = exerciseData(result);
            const storedId = await this.repository.insertSnapshot(transaction, {
              ...owner,
              exerciseId,
              meta: data.meta,
              exercise: data.exercise,
              plannedTypes: [],
            });
            data.meta['exercise_id'] = storedId;
            return result;
          }),
    };
  }

  async get(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<RetainedWritingExerciseResponse> {
    const snapshot = await this.ownedSnapshot(owner, exerciseId);
    if (
      snapshot.sessionId === undefined &&
      snapshot.meta['type'] !== 'long_writing'
    ) {
      throw this.notFound();
    }
    const meta = { ...snapshot.meta, exercise_id: exerciseId };
    const data =
      snapshot.sessionId === undefined
        ? { meta, exercise: snapshot.exercise }
        : {
            meta,
            exercise: snapshot.exercise,
            planned_types: snapshot.plannedTypes,
          };
    // Creation validates provider JSON before it reaches the durable snapshot.
    return data as RetainedWritingExerciseResponse;
  }

  async getForPractice(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<Pick<WritingPracticeExerciseSnapshot, 'meta' | 'exercise'>> {
    const snapshot = await this.ownedSnapshot(owner, exerciseId);
    const type = snapshot.meta['type'];
    if (
      snapshot.sessionId === undefined &&
      type !== 'long_writing' &&
      !isMicroExerciseType(type)
    ) {
      throw this.notFound();
    }
    return {
      meta: { ...snapshot.meta, exercise_id: exerciseId },
      exercise: snapshot.exercise,
    };
  }

  async getStandaloneMicro(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<RetainedStandaloneMicroExerciseResponse> {
    const snapshot = await this.ownedSnapshot(owner, exerciseId);
    if (
      snapshot.sessionId !== undefined ||
      !isMicroExerciseType(snapshot.meta['type'])
    ) {
      throw this.notFound();
    }
    return {
      meta: { ...snapshot.meta, exercise_id: exerciseId },
      exercise: snapshot.exercise,
    } as RetainedStandaloneMicroExerciseResponse;
  }

  private async ownedSnapshot(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<WritingPracticeExerciseSnapshot> {
    const snapshot = isWritingPracticeExerciseId(exerciseId)
      ? await this.repository.findByIdForOwner(owner, exerciseId)
      : undefined;
    if (snapshot === undefined) throw this.notFound();
    const storedExerciseId = snapshot.meta['exercise_id'];
    if (storedExerciseId !== undefined && storedExerciseId !== exerciseId) {
      throw internalError('stored Writing exercise identity is malformed');
    }
    return snapshot;
  }

  private notFound(): AppError {
    return new AppError({
      code: 'NOT_FOUND',
      message: 'Writing practice exercise was not found',
      retryable: false,
    });
  }
}

export const WRITING_PRACTICE_EXERCISE_SNAPSHOTS = Symbol(
  'WRITING_PRACTICE_EXERCISE_SNAPSHOTS',
);
