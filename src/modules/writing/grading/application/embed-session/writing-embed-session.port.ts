import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export type WritingEmbedSession = WritingPracticeExerciseOwner & {
  readonly tokenHash: string;
  readonly apiKeyHash: string;
  readonly exerciseId: string;
  readonly embedId: string;
  readonly parentOrigin: string;
  readonly expiresAt: Date;
};

export interface WritingEmbedSessionRepositoryPort {
  insert(session: WritingEmbedSession): Promise<void>;
  find(tokenHash: string): Promise<WritingEmbedSession | undefined>;
  eraseByEndUser(
    subject: { organizationId: string; endUserId: string },
    limit: number,
  ): Promise<number>;
  countByEndUser(subject: {
    organizationId: string;
    endUserId: string;
  }): Promise<number>;
  deleteExpired(cutoff: Date, limit: number): Promise<number>;
}

export const WRITING_EMBED_SESSION_REPOSITORY = Symbol(
  'WRITING_EMBED_SESSION_REPOSITORY',
);
