import { randomUUID } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import type {
  WritingPracticeAssignmentKey,
  WritingPracticeRoutingPort,
  WritingPracticeSubjectUpstreams,
} from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import { organizationTransaction } from '@/modules/persistence/persistence.module';
import type { Prisma, PrismaClient } from '@prisma-client/client';

async function isDevPaused(
  transaction: Prisma.TransactionClient,
): Promise<boolean> {
  // The operator UPDATE conflicts with this lock until the admission is durable.
  const [control] = await transaction.$queryRaw<{ paused: boolean }[]>`
    SELECT paused FROM writing_practice_dev_control WHERE id = 1 FOR SHARE
  `;
  if (control === undefined)
    throw internalError('Writing Dev control is missing');
  return control.paused;
}

export class PostgresWritingPracticeRouting
  implements WritingPracticeRoutingPort
{
  constructor(private readonly prisma: PrismaClient) {}

  async resolve(
    key: WritingPracticeAssignmentKey,
    selectDev: (paused: boolean) => boolean,
  ): Promise<boolean> {
    try {
      return await organizationTransaction(
        this.prisma,
        key.organizationId,
        async (transaction) => {
          const assignments = transaction.writingPracticeSessionAssignment;
          const saved = await assignments.findUnique({ where: key });
          if (saved !== null) return saved.useDev;

          const useDev = selectDev(await isDevPaused(transaction));
          await assignments.createMany({
            data: { ...key, useDev },
            skipDuplicates: true,
          });
          return (await assignments.findUniqueOrThrow({ where: key })).useDev;
        },
      );
    } catch (error) {
      throw databaseUnavailableError(
        error,
        'Writing practice session routing is temporarily unavailable',
      );
    }
  }

  async admitDevAttempt(): Promise<string | null> {
    try {
      // The row lock and attempt insert commit together, before any HTTP work.
      const [attempt] = await this.prisma.$queryRaw<{ id: string | null }[]>`
        WITH control AS (
          SELECT paused FROM writing_practice_dev_control WHERE id = 1 FOR SHARE
        ), admitted AS (
          INSERT INTO writing_practice_dev_attempts (id)
          SELECT ${randomUUID()}::uuid FROM control WHERE NOT paused
          RETURNING id
        )
        SELECT admitted.id FROM control LEFT JOIN admitted ON TRUE
      `;
      if (attempt === undefined)
        throw internalError('Writing Dev control is missing');
      return attempt.id;
    } catch (error) {
      throw databaseUnavailableError(
        error,
        'Writing Dev dispatch control is temporarily unavailable',
      );
    }
  }

  async finishDevAttempt(attemptId: string): Promise<void> {
    await this.prisma.writingPracticeDevAttempt.deleteMany({
      where: { id: attemptId },
    });
  }

  async listSubjectUpstreams(key: {
    readonly organizationId: string;
    readonly endUserId: string;
    readonly limit: number;
  }): Promise<WritingPracticeSubjectUpstreams> {
    return organizationTransaction(
      this.prisma,
      key.organizationId,
      async (transaction) => {
        const rows =
          await transaction.writingPracticeSessionAssignment.findMany({
            where: {
              organizationId: key.organizationId,
              endUserId: key.endUserId,
            },
            select: { useDev: true },
            orderBy: { sessionKey: 'asc' },
            take: key.limit + 1,
          });
        return {
          upstreams: rows.slice(0, key.limit).map(({ useDev }) => useDev),
          truncated: rows.length > key.limit,
        };
      },
    );
  }

  async eraseSubjectAssignments(
    key: { readonly organizationId: string; readonly endUserId: string },
    limit: number,
  ): Promise<number> {
    return organizationTransaction(
      this.prisma,
      key.organizationId,
      async (transaction) => {
        const rows = await transaction.$queryRawUnsafe<
          readonly { session_key: string }[]
        >(
          `WITH candidates AS (
             SELECT session_key FROM writing_practice_session_assignments
             WHERE organization_id = $1 AND end_user_id = $2
             ORDER BY session_key
             LIMIT $3
           )
           DELETE FROM writing_practice_session_assignments AS assignment
           USING candidates
           WHERE assignment.session_key = candidates.session_key
             AND assignment.organization_id = $1 AND assignment.end_user_id = $2
           RETURNING assignment.session_key`,
          key.organizationId,
          key.endUserId,
          limit,
        );
        return rows.length;
      },
    );
  }

  async countSubjectAssignments(key: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return organizationTransaction(
      this.prisma,
      key.organizationId,
      async (transaction) =>
        transaction.writingPracticeSessionAssignment.count({
          where: {
            organizationId: key.organizationId,
            endUserId: key.endUserId,
          },
        }),
    );
  }
}
