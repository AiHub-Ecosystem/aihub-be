import { internalError } from '@/common/errors/app-error';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type {
  InsertPracticeAttemptInput,
  PracticeAttemptPosition,
  StoredPracticeAttempt,
  WritingPracticeAttemptRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { countRowsByEndUser } from './count-rows-by-end-user';

/** Test double for the durable attempt store, shared by the HTTP specs. */
export class InMemoryWritingPracticeAttemptRepository
  implements WritingPracticeAttemptRepositoryPort
{
  private readonly byId = new Map<string, InsertPracticeAttemptInput>();
  private clock = new Date('2026-12-15T06:00:01.000Z');
  private readonly missingSessionExercises = new Set<string>();

  setNow(now: Date): void {
    this.clock = now;
  }

  markSessionExerciseMissing(exerciseId: string): void {
    this.missingSessionExercises.add(exerciseId);
  }

  lockExerciseForSessionAttempt(
    _transaction: unknown,
    _owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<boolean> {
    return Promise.resolve(!this.missingSessionExercises.has(exerciseId));
  }

  oldestSessionAttemptAtLimit(
    _transaction: unknown,
    exerciseId: string,
    since: Date,
    limit: number,
  ): Promise<Date | null> {
    const recent = [...this.byId.values()]
      .filter(
        (attempt) =>
          attempt.exerciseId === exerciseId &&
          attempt.fromEmbedSession &&
          Date.parse(attempt.serverReceiptTime) > since.getTime(),
      )
      .sort(
        (left, right) =>
          Date.parse(right.serverReceiptTime) -
          Date.parse(left.serverReceiptTime),
      )
      .slice(0, limit);
    const oldest = recent[recent.length - 1];
    return Promise.resolve(
      recent.length >= limit && oldest !== undefined
        ? new Date(oldest.serverReceiptTime)
        : null,
    );
  }

  now(): Promise<Date> {
    return Promise.resolve(this.clock);
  }

  get attemptCount(): number {
    return this.byId.size;
  }

  attemptById(attemptId: string): InsertPracticeAttemptInput | undefined {
    const found = this.byId.get(attemptId);
    return found === undefined
      ? undefined
      : (JSON.parse(JSON.stringify(found)) as InsertPracticeAttemptInput);
  }

  clear(): void {
    this.byId.clear();
  }

  insertAttempt(
    _transaction: unknown,
    attempt: InsertPracticeAttemptInput,
  ): Promise<void> {
    const existing = this.byId.get(attempt.attemptId);
    if (
      existing !== undefined &&
      canonicalJson(existing) !== canonicalJson(attempt)
    ) {
      throw internalError('stored practice attempt differs from the result');
    }
    this.byId.set(
      attempt.attemptId,
      JSON.parse(JSON.stringify(attempt)) as InsertPracticeAttemptInput,
    );
    return Promise.resolve();
  }

  listForExercise(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    after: PracticeAttemptPosition | undefined,
    limit: number,
  ): Promise<readonly StoredPracticeAttempt[]> {
    const ordered = [...this.byId.values()]
      .filter(
        (attempt) =>
          attempt.environment === owner.environment &&
          attempt.organizationId === owner.organizationId &&
          attempt.endUserId === owner.endUserId &&
          attempt.exerciseId === exerciseId,
      )
      .sort((left, right) => {
        const byTime =
          Date.parse(right.serverReceiptTime) -
          Date.parse(left.serverReceiptTime);
        return byTime !== 0
          ? byTime
          : right.attemptId.localeCompare(left.attemptId);
      })
      .filter(
        (attempt) =>
          after === undefined ||
          attempt.serverReceiptTime < after.receiptTime ||
          (attempt.serverReceiptTime === after.receiptTime &&
            attempt.attemptId < after.attemptId),
      );
    return Promise.resolve(
      ordered
        .slice(0, limit)
        .map(
          ({ fromEmbedSession: _fromEmbedSession, ...attempt }) =>
            JSON.parse(JSON.stringify(attempt)) as StoredPracticeAttempt,
        ),
    );
  }

  eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    let erased = 0;
    for (const [attemptId, attempt] of this.byId) {
      if (erased === limit) break;
      if (
        attempt.organizationId === subject.organizationId &&
        attempt.endUserId === subject.endUserId
      ) {
        this.byId.delete(attemptId);
        erased += 1;
      }
    }
    return Promise.resolve(erased);
  }

  countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return Promise.resolve(countRowsByEndUser(this.byId.values(), subject));
  }
}
