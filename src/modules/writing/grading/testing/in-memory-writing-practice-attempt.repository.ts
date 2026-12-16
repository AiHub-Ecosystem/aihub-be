import { internalError } from '@/common/errors/app-error';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type {
  StoredPracticeAttempt,
  WritingPracticeAttemptRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-attempt.port';

/** Test double for the durable attempt store, shared by the HTTP specs. */
export class InMemoryWritingPracticeAttemptRepository
  implements WritingPracticeAttemptRepositoryPort
{
  private readonly byId = new Map<string, StoredPracticeAttempt>();
  private clock = new Date('2026-12-15T06:00:01.000Z');

  setNow(now: Date): void {
    this.clock = now;
  }

  now(): Promise<Date> {
    return Promise.resolve(this.clock);
  }

  get attemptCount(): number {
    return this.byId.size;
  }

  attemptById(attemptId: string): StoredPracticeAttempt | undefined {
    const found = this.byId.get(attemptId);
    return found === undefined
      ? undefined
      : (JSON.parse(JSON.stringify(found)) as StoredPracticeAttempt);
  }

  clear(): void {
    this.byId.clear();
  }

  insertAttempt(
    _transaction: unknown,
    attempt: StoredPracticeAttempt,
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
      JSON.parse(JSON.stringify(attempt)) as StoredPracticeAttempt,
    );
    return Promise.resolve();
  }
}
