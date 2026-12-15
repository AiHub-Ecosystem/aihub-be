import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { canonicalJson } from '@/common/serialization/canonical-json';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import type {
  WritingPracticeExerciseOwner,
  WritingPracticeExerciseRepositoryPort,
  WritingPracticeExerciseSnapshot,
} from '@/modules/writing/grading/application/writing-practice-exercise.port';

type WritingPracticeExerciseRow = {
  exerciseId: string;
  environment: string;
  organizationId: string;
  endUserId: string;
  sessionId: string;
  exerciseIndex: number;
  meta: unknown;
  exercise: unknown;
  plannedTypes: unknown;
};

function toSnapshot(
  row: WritingPracticeExerciseRow,
): WritingPracticeExerciseSnapshot {
  if (
    !isRecord(row.meta) ||
    !Array.isArray(row.exercise) ||
    !Array.isArray(row.plannedTypes)
  ) {
    throw internalError('stored practice exercise snapshot is malformed');
  }
  return {
    exerciseId: row.exerciseId,
    environment: row.environment,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    sessionId: row.sessionId,
    exerciseIndex: row.exerciseIndex,
    meta: row.meta,
    exercise: row.exercise,
    plannedTypes: row.plannedTypes,
  };
}

const INSERT_SNAPSHOT_SQL = `
  INSERT INTO writing_practice_exercises (
    exercise_id,
    environment,
    organization_id,
    end_user_id,
    session_id,
    exercise_index,
    meta,
    exercise,
    planned_types
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)
  ON CONFLICT (exercise_id) DO NOTHING
  RETURNING exercise_id
`;

export class PostgresWritingPracticeExerciseRepository
  implements WritingPracticeExerciseRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async insertSnapshot(
    transaction: unknown,
    snapshot: WritingPracticeExerciseSnapshot,
  ): Promise<void> {
    const client = transaction as Prisma.TransactionClient;
    const inserted = await client.$queryRawUnsafe<{ exercise_id: string }[]>(
      INSERT_SNAPSHOT_SQL,
      snapshot.exerciseId,
      snapshot.environment,
      snapshot.organizationId,
      snapshot.endUserId,
      snapshot.sessionId,
      snapshot.exerciseIndex,
      JSON.stringify(snapshot.meta),
      JSON.stringify(snapshot.exercise),
      JSON.stringify(snapshot.plannedTypes),
    );
    if (inserted.length > 0) return;
    const existing = await client.writingPracticeExercise.findUnique({
      where: { exerciseId: snapshot.exerciseId },
    });
    if (
      existing === null ||
      existing.environment !== snapshot.environment ||
      existing.organizationId !== snapshot.organizationId ||
      existing.endUserId !== snapshot.endUserId ||
      existing.sessionId !== snapshot.sessionId ||
      existing.exerciseIndex !== snapshot.exerciseIndex ||
      canonicalJson(existing.meta) !== canonicalJson(snapshot.meta) ||
      canonicalJson(existing.exercise) !== canonicalJson(snapshot.exercise)
    ) {
      throw internalError(
        'stored practice exercise differs from the completed result',
      );
    }
  }

  async findByOwnerAndSessionIndex(
    owner: WritingPracticeExerciseOwner,
    sessionId: string,
    exerciseIndex: number,
  ): Promise<WritingPracticeExerciseSnapshot | undefined> {
    const row = await this.client.writingPracticeExercise.findFirst({
      where: {
        environment: owner.environment,
        organizationId: owner.organizationId,
        endUserId: owner.endUserId,
        sessionId: sessionId.toLowerCase(),
        exerciseIndex,
      },
    });
    return row === null ? undefined : toSnapshot(row);
  }

  async findByIdForOwner(
    owner: WritingPracticeExerciseOwner,
    exerciseId: string,
  ): Promise<WritingPracticeExerciseSnapshot | undefined> {
    const row = await this.client.writingPracticeExercise.findFirst({
      where: {
        exerciseId,
        environment: owner.environment,
        organizationId: owner.organizationId,
        endUserId: owner.endUserId,
      },
    });
    return row === null ? undefined : toSnapshot(row);
  }

  async eraseByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    const result = await this.client.writingPracticeExercise.deleteMany({
      where: {
        organizationId: subject.organizationId,
        endUserId: subject.endUserId,
      },
    });
    return result.count;
  }
}
