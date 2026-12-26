import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { isAihubEnvironment } from '@/common/request-context/aihub-environment';
import type { Prisma, PrismaClient } from '@prisma-client/client';

import { practiceExerciseContentEqual } from '@/modules/writing/grading/application/writing-practice-exercise-identity';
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
  sessionId: string | null;
  exerciseIndex: number | null;
  meta: unknown;
  exercise: unknown;
  plannedTypes: unknown;
};

function toSnapshot(
  row: WritingPracticeExerciseRow,
): WritingPracticeExerciseSnapshot {
  if (
    !isAihubEnvironment(row.environment) ||
    !isRecord(row.meta) ||
    !Array.isArray(row.exercise) ||
    !Array.isArray(row.plannedTypes)
  ) {
    throw internalError('stored practice exercise snapshot is malformed');
  }
  const snapshot = {
    exerciseId: row.exerciseId,
    environment: row.environment,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    meta: row.meta,
    exercise: row.exercise,
    plannedTypes: row.plannedTypes,
  };
  if (row.sessionId === null && row.exerciseIndex === null) return snapshot;
  if (row.sessionId !== null && row.exerciseIndex !== null) {
    return {
      ...snapshot,
      sessionId: row.sessionId,
      exerciseIndex: row.exerciseIndex,
    };
  }
  throw internalError('stored practice exercise snapshot is malformed');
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
  ON CONFLICT DO NOTHING
  RETURNING exercise_id
`;

export class PostgresWritingPracticeExerciseRepository
  implements WritingPracticeExerciseRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async insertSnapshot(
    transaction: unknown,
    snapshot: WritingPracticeExerciseSnapshot,
  ): Promise<string> {
    const client = transaction as Prisma.TransactionClient;
    const inserted = await client.$queryRawUnsafe<{ exercise_id: string }[]>(
      INSERT_SNAPSHOT_SQL,
      snapshot.exerciseId,
      snapshot.environment,
      snapshot.organizationId,
      snapshot.endUserId,
      snapshot.sessionId ?? null,
      snapshot.exerciseIndex ?? null,
      JSON.stringify(snapshot.meta),
      JSON.stringify(snapshot.exercise),
      JSON.stringify(snapshot.plannedTypes),
    );
    const insertedRow = inserted[0];
    if (insertedRow !== undefined) return insertedRow.exercise_id;
    if (snapshot.sessionId === undefined) {
      throw internalError('standalone Writing exercise id already exists');
    }
    // A concurrent request stored this owner/session/index first: the unique
    // owner-session constraint decided, and both callers answer with its id.
    const existing = await client.writingPracticeExercise.findFirst({
      where: {
        environment: snapshot.environment,
        organizationId: snapshot.organizationId,
        endUserId: snapshot.endUserId,
        sessionId: snapshot.sessionId,
        exerciseIndex: snapshot.exerciseIndex,
      },
    });
    if (
      existing === null ||
      !practiceExerciseContentEqual(
        {
          meta: isRecord(existing.meta) ? existing.meta : {},
          exercise: Array.isArray(existing.exercise) ? existing.exercise : [],
          plannedTypes: Array.isArray(existing.plannedTypes)
            ? existing.plannedTypes
            : [],
        },
        snapshot,
      )
    ) {
      throw internalError(
        'stored practice exercise differs from the completed result',
      );
    }
    return existing.exerciseId;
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

  async eraseByEndUser(
    subject: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    const rows = await this.client.writingPracticeExercise.findMany({
      where: {
        organizationId: subject.organizationId,
        endUserId: subject.endUserId,
      },
      select: { exerciseId: true },
      orderBy: { exerciseId: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.client.writingPracticeExercise.deleteMany({
      where: { exerciseId: { in: rows.map((row) => row.exerciseId) } },
    });
    return result.count;
  }

  async countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return await this.client.writingPracticeExercise.count({
      where: {
        organizationId: subject.organizationId,
        endUserId: subject.endUserId,
      },
    });
  }
}
