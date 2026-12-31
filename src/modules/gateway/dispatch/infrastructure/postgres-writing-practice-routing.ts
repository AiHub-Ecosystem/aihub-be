import { randomUUID } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import type {
  WritingPracticeAssignmentKey,
  WritingPracticeRoutingPort,
  WritingPracticeSubjectUpstreams,
} from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  organizationTransaction,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

async function isDevPaused(
  transaction: PrismaTransactionClient,
): Promise<boolean> {
  // The operator UPDATE conflicts with this lock until the admission is durable.
  const [control] = await queryRawRows<{ paused: boolean }>(
    transaction,
    'SELECT paused FROM writing_practice_dev_control WHERE id = 1 FOR SHARE',
    [],
    { paused: 'pg/bool@1' },
  );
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
          const assignments =
            transaction.orm.public.WritingPracticeSessionAssignment;
          const existing = await assignments.where(key).first();
          if (existing !== null) return existing.useDev;

          const useDev = selectDev(await isDevPaused(transaction));
          await assignments.createAndCount([{ ...key, useDev }], {
            onConflict: 'skip',
          });
          const persisted = await assignments.where(key).first();
          if (persisted === null)
            throw internalError('Writing practice route was not persisted');
          return persisted.useDev;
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
      const [attempt] = await queryRawRows<{ id: string | null }>(
        this.prisma,
        '\n        WITH control AS (\n          SELECT paused FROM writing_practice_dev_control WHERE id = 1 FOR SHARE\n        ), admitted AS (\n          INSERT INTO writing_practice_dev_attempts (id)\n          SELECT $1::uuid FROM control WHERE NOT paused\n          RETURNING id\n        )\n        SELECT admitted.id FROM control LEFT JOIN admitted ON TRUE\n      ',
        [randomUUID()],
        { id: 'pg/text@1' },
      );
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
    await this.prisma.orm.public.WritingPracticeDevAttempt.where({
      id: attemptId,
    }).deleteAndCount();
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
          await transaction.orm.public.WritingPracticeSessionAssignment.where(
            (f, { fns }) =>
              fns.and(
                f.organizationId.eq(key.organizationId),
                f.endUserId.eq(key.endUserId),
              ),
          )
            .select('useDev')
            .orderBy((f) => f.sessionKey.asc())
            .limit(key.limit + 1)
            .all();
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
        const rows = await queryRawRows<{ session_key: string }>(
          transaction,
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
          [key.organizationId, key.endUserId, limit],
          { session_key: 'pg/text@1' },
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
        transaction.orm.public.WritingPracticeSessionAssignment.where({
          organizationId: key.organizationId,
          endUserId: key.endUserId,
        })
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
    );
  }
}
