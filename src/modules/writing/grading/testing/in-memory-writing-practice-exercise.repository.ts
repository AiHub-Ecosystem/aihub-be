import { internalError } from '@/common/errors/app-error';
import { practiceExerciseContentEqual } from '@/modules/writing/grading/application/writing-practice-exercise-identity';
import type {
  WritingPracticeExerciseOwner,
  WritingPracticeExerciseRepositoryPort,
  WritingPracticeExerciseSnapshot,
} from '@/modules/writing/grading/application/writing-practice-exercise.port';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Test double for the durable snapshot store, shared by the HTTP specs. */
export class InMemoryWritingPracticeExerciseRepository
  implements WritingPracticeExerciseRepositoryPort
{
  private readonly byIdentity = new Map<
    string,
    WritingPracticeExerciseSnapshot
  >();
  private readonly byId = new Map<string, WritingPracticeExerciseSnapshot>();

  insert(snapshot: WritingPracticeExerciseSnapshot): void {
    const stored = clone(snapshot);
    this.byIdentity.set(
      InMemoryWritingPracticeExerciseRepository.identityKey(snapshot),
      stored,
    );
    this.byId.set(stored.exerciseId, stored);
  }

  clear(): void {
    this.byIdentity.clear();
    this.byId.clear();
  }

  /** Direct lookup for specs, bypassing the owner filter on purpose. */
  snapshotById(
    exerciseId: string,
  ): WritingPracticeExerciseSnapshot | undefined {
    const found = this.byId.get(exerciseId);
    return found === undefined ? undefined : clone(found);
  }

  insertSnapshot(
    _transaction: unknown,
    snapshot: WritingPracticeExerciseSnapshot,
  ): Promise<string> {
    const existing = this.byIdentity.get(
      InMemoryWritingPracticeExerciseRepository.identityKey(snapshot),
    );
    if (existing !== undefined) {
      if (!practiceExerciseContentEqual(existing, snapshot)) {
        throw internalError(
          'stored practice exercise differs from the completed result',
        );
      }
      return Promise.resolve(existing.exerciseId);
    }
    this.insert(snapshot);
    return Promise.resolve(snapshot.exerciseId);
  }

  private static identityKey(
    owner: WritingPracticeExerciseOwner,
    sessionId: string,
    exerciseIndex: number,
  ): string;
  private static identityKey(snapshot: WritingPracticeExerciseSnapshot): string;
  private static identityKey(
    ownerOrSnapshot:
      | WritingPracticeExerciseOwner
      | WritingPracticeExerciseSnapshot,
    sessionId?: string,
    exerciseIndex?: number,
  ): string {
    const owner = ownerOrSnapshot;
    const session =
      sessionId ?? (owner as WritingPracticeExerciseSnapshot).sessionId;
    const index =
      exerciseIndex ?? (owner as WritingPracticeExerciseSnapshot).exerciseIndex;
    return [
      owner.environment,
      owner.organizationId,
      owner.endUserId,
      session.toLowerCase(),
      index,
    ].join('|');
  }

  findByOwnerAndSessionIndex(
    owner: WritingPracticeExerciseOwner,
    sessionId: string,
    exerciseIndex: number,
  ): Promise<WritingPracticeExerciseSnapshot | undefined> {
    const found = this.byIdentity.get(
      InMemoryWritingPracticeExerciseRepository.identityKey(
        owner,
        sessionId,
        exerciseIndex,
      ),
    );
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  findByIdForOwner(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<WritingPracticeExerciseSnapshot | undefined> {
    const found = this.byId.get(exerciseId);
    if (
      found === undefined ||
      found.environment !== owner.environment ||
      found.organizationId !== owner.organizationId ||
      found.endUserId !== owner.endUserId
    ) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve(clone(found));
  }

  eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    const selected = [...this.byId.values()]
      .filter(
        (snapshot) =>
          snapshot.organizationId === subject.organizationId &&
          snapshot.endUserId === subject.endUserId,
      )
      .sort((left, right) => left.exerciseId.localeCompare(right.exerciseId))
      .slice(0, limit);
    for (const snapshot of selected) {
      this.byIdentity.delete(
        InMemoryWritingPracticeExerciseRepository.identityKey(snapshot),
      );
      this.byId.delete(snapshot.exerciseId);
    }
    return Promise.resolve(selected.length);
  }
}
