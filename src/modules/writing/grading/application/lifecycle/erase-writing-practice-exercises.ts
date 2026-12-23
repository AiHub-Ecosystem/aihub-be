import type { WritingPracticeExerciseRepositoryPort } from '@/modules/writing/grading/application/writing-practice-exercise.port';

export interface WritingPracticeErasureResult {
  readonly erased: number;
}

/**
 * Practice-exercise erasure (#2411): removes every retained exercise snapshot
 * of one Organization and End-User ID pair from the connected runtime
 * database. The resumable #2259 workflow composes this step; fencing new
 * work and provider deletion stay with that workflow (ADR-0254 decisions 24
 * and 25). Each call erases at most its batch limit, so a retry simply finds
 * what is left.
 */
export class EraseWritingPracticeExercises {
  constructor(
    private readonly repository: Pick<
      WritingPracticeExerciseRepositoryPort,
      'countByEndUser' | 'eraseByEndUser'
    >,
  ) {}

  async execute(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<WritingPracticeErasureResult> {
    return { erased: await this.repository.eraseByEndUser(subject, limit) };
  }

  /** Exercises left for a later batch. */
  async countRemaining(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return await this.repository.countByEndUser(subject);
  }
}
