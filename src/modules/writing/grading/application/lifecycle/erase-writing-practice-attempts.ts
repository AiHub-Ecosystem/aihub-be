import type { WritingPracticeAttemptRepositoryPort } from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeGradeRepositoryPort } from '@/modules/writing/grading/application/writing-practice-grade.port';

/**
 * Practice attempt and grade erasure (#2415, ADR-0254 decision 24): removes
 * one subject's immutable grading records in bounded batches. Attempts go
 * first because an attempt only references grade IDs as evidence; both run
 * before the exercise snapshot delete so a crash between batches leaves rows
 * the next sweep still finds by subject. Exercises, questions and session
 * bindings are removed by the exercise step that cascades the remaining rows.
 */
export class EraseWritingPracticeAttempts {
  constructor(
    private readonly attempts: WritingPracticeAttemptRepositoryPort,
    private readonly grades: WritingPracticeGradeRepositoryPort,
  ) {}

  async eraseAttempts(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    return await this.attempts.eraseByEndUser(subject, limit);
  }

  async countAttempts(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return await this.attempts.countByEndUser(subject);
  }

  async eraseGrades(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    return await this.grades.eraseByEndUser(subject, limit);
  }

  async countGrades(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return await this.grades.countByEndUser(subject);
  }
}
