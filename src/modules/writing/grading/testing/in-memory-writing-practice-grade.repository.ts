import { internalError } from '@/common/errors/app-error';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type {
  StoredPracticeGrade,
  StoredPracticeGradeRow,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import type { CandidateGrade } from '@/modules/writing/grading/domain/writing-practice-verification';
import { countRowsByEndUser } from './count-rows-by-end-user';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Test double for the immutable grade store. */
export class InMemoryWritingPracticeGradeRepository
  implements WritingPracticeGradeRepositoryPort
{
  private readonly byId = new Map<string, StoredPracticeGradeRow>();
  private clock = new Date('2026-12-16T00:00:00.000Z');

  get gradeCount(): number {
    return this.byId.size;
  }

  gradeById(gradeId: string): StoredPracticeGradeRow | undefined {
    const found = this.byId.get(gradeId);
    return found === undefined ? undefined : clone(found);
  }

  setNow(now: Date): void {
    this.clock = now;
  }

  /** Same conflict rule as Postgres: every field but the commit time. */
  insert(grade: StoredPracticeGradeRow): void {
    const existing = this.byId.get(grade.gradeId);
    const { createdAt: _ignored, ...content } = grade;
    if (existing === undefined) {
      this.byId.set(grade.gradeId, clone(grade));
      return;
    }
    const { createdAt: _existingIgnored, ...existingContent } = existing;
    if (canonicalJson(existingContent) !== canonicalJson(content)) {
      throw internalError('stored practice grade differs from the result');
    }
  }

  clear(): void {
    this.byId.clear();
  }

  insertGrade(
    _transaction: unknown,
    grade: StoredPracticeGrade,
  ): Promise<StoredPracticeGradeRow> {
    const stored = { ...grade, createdAt: this.clock.toISOString() };
    this.insert(stored);
    return Promise.resolve(clone(this.byId.get(stored.gradeId) ?? stored));
  }

  findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    _transaction: unknown,
  ): Promise<readonly CandidateGrade[]> {
    // Any order is a valid store answer: the domain selects the newest grade
    // (selectNewestGrade), so this double keeps insertion order and mirrors
    // nothing.
    const candidates = [...this.byId.values()]
      .filter(
        (grade) =>
          grade.environment === owner.environment &&
          grade.organizationId === owner.organizationId &&
          grade.endUserId === owner.endUserId &&
          grade.exerciseId === exerciseId,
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

  eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    let erased = 0;
    for (const [gradeId, grade] of this.byId) {
      if (erased === limit) break;
      if (
        grade.organizationId === subject.organizationId &&
        grade.endUserId === subject.endUserId
      ) {
        this.byId.delete(gradeId);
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
