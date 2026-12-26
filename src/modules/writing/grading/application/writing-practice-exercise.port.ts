import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export type { WritingPracticeExerciseOwner };

export type WritingPracticeExerciseSnapshot = WritingPracticeExerciseOwner & {
  readonly exerciseId: string;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly exercise: readonly unknown[];
  readonly plannedTypes: readonly unknown[];
} & (
    | { readonly sessionId: string; readonly exerciseIndex: number }
    | { readonly sessionId?: undefined; readonly exerciseIndex?: undefined }
  );

export interface WritingPracticeExerciseRepositoryPort {
  /**
   * Writes the immutable snapshot inside the caller's completion
   * transaction. `transaction` is opaque here: the Postgres adapter receives
   * the idempotency completion's transaction client, the in-memory adapter
   * ignores it. An already-stored identical snapshot is success; different
   * content for the same exercise refuses the write. The returned id is the
   * stored row's: the snapshot's own id, or the id of the row a concurrent
   * request stored first for the same owner, session and index. Standalone
   * exercises have no session identity and use their generated exercise id.
   */
  insertSnapshot(
    transaction: unknown,
    snapshot: WritingPracticeExerciseSnapshot,
  ): Promise<string>;
  findByOwnerAndSessionIndex(
    owner: WritingPracticeExerciseOwner,
    sessionId: string,
    exerciseIndex: number,
  ): Promise<WritingPracticeExerciseSnapshot | undefined>;
  findByIdForOwner(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<WritingPracticeExerciseSnapshot | undefined>;
  eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number>;
  /** Retained exercises of one subject. */
  countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number>;
}

export const WRITING_PRACTICE_EXERCISE_REPOSITORY = Symbol(
  'WRITING_PRACTICE_EXERCISE_REPOSITORY',
);
