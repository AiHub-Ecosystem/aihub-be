import { internalError } from '@/common/errors/app-error';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type {
  StoredPracticeGrade,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { CandidateGrade } from '@/modules/writing/grading/domain/writing-practice-verification';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Test double for the immutable grade store. */
export class InMemoryWritingPracticeGradeRepository
  implements WritingPracticeGradeRepositoryPort
{
  private readonly byId = new Map<string, StoredPracticeGrade>();
  private clock = new Date('2026-12-16T00:00:00.000Z');

  get gradeCount(): number {
    return this.byId.size;
  }

  gradeById(gradeId: string): StoredPracticeGrade | undefined {
    const found = this.byId.get(gradeId);
    return found === undefined ? undefined : clone(found);
  }

  setNow(now: Date): void {
    this.clock = now;
  }

  insert(grade: StoredPracticeGrade): void {
    const existing = this.byId.get(grade.gradeId);
    if (
      existing !== undefined &&
      canonicalJson(existing) !== canonicalJson(grade)
    ) {
      throw internalError('stored practice grade differs from the result');
    }
    this.byId.set(grade.gradeId, clone(grade));
  }

  clear(): void {
    this.byId.clear();
  }

  now(): Promise<Date> {
    return Promise.resolve(this.clock);
  }

  insertGrade(
    _transaction: unknown,
    grade: StoredPracticeGrade,
  ): Promise<StoredPracticeGrade> {
    const stored = { ...grade, createdAt: this.clock.toISOString() };
    this.insert(stored);
    return Promise.resolve(clone(stored));
  }

  findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    boundary: Date,
    _transaction?: unknown,
  ): Promise<readonly CandidateGrade[]> {
    const candidates = [...this.byId.values()]
      .filter(
        (grade) =>
          grade.environment === owner.environment &&
          grade.organizationId === owner.organizationId &&
          grade.endUserId === owner.endUserId &&
          grade.exerciseId === exerciseId &&
          new Date(grade.createdAt).getTime() <= boundary.getTime(),
      )
      .map((grade) => ({
        gradeId: grade.gradeId,
        questionNo: grade.questionNo,
        answerSha256: grade.answerSha256,
        outcome: grade.outcome,
        score: grade.score,
        createdAt: new Date(grade.createdAt),
      }));
    return Promise.resolve(candidates);
  }

  recordFailedGrade(grade: StoredPracticeGrade): Promise<void> {
    this.insert({ ...grade, createdAt: this.clock.toISOString() });
    return Promise.resolve();
  }
}
