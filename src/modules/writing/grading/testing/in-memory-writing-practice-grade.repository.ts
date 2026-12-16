import { internalError } from '@/common/errors/app-error';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type {
  GradeCandidate,
  StoredPracticeGrade,
  WritingPracticeGradeRepositoryPort,
} from '@/modules/writing/grading/application/writing-practice-grade.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Test double for the immutable grade store. */
export class InMemoryWritingPracticeGradeRepository
  implements WritingPracticeGradeRepositoryPort
{
  private readonly byId = new Map<string, StoredPracticeGrade>();

  get gradeCount(): number {
    return this.byId.size;
  }

  gradeById(gradeId: string): StoredPracticeGrade | undefined {
    const found = this.byId.get(gradeId);
    return found === undefined ? undefined : clone(found);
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

  insertGrade(
    _transaction: unknown,
    grade: StoredPracticeGrade,
  ): Promise<void> {
    this.insert(grade);
    return Promise.resolve();
  }

  findCandidatesForAttempt(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
    boundary: Date,
    _transaction?: unknown,
  ): Promise<readonly GradeCandidate[]> {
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
    this.insert(grade);
    return Promise.resolve();
  }

  eraseByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    let erased = 0;
    for (const [gradeId, grade] of this.byId) {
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
}
