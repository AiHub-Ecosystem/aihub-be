import { OPERATION_IDS } from '@/catalog/operations/operation-id';
import type { DispatchAttemptStart } from '@/modules/metering/public/dispatch-attempts';
import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';
import {
  type PostgresRawRow,
  type PrismaClient,
} from '@/modules/persistence/persistence.module';
import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';

function fakePrisma(rows: readonly PostgresRawRow[] = []) {
  const query = jest.fn(async (text: string) => {
    if (text.includes('set_config')) return [];
    return rows;
  });
  const execute = jest.fn().mockResolvedValue(1);
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const legacyClient = {
    $queryRawUnsafe: query,
    $executeRawUnsafe: execute,
    transaction: async <Result>(
      callback: (tx: {
        readonly $queryRawUnsafe: typeof query;
        readonly $executeRawUnsafe: typeof execute;
        readonly dispatchAttempt: { readonly updateMany: typeof updateMany };
      }) => Promise<Result>,
    ) =>
      callback({
        $queryRawUnsafe: query,
        $executeRawUnsafe: execute,
        dispatchAttempt: { updateMany },
      }),
    dispatchAttempt: { updateMany },
  };
  return {
    client: prismaFromLegacyUnsafe(legacyClient) as PrismaClient,
    query,
    execute,
    updateMany,
  };
}

describe('PostgresDispatchAttemptRepository', () => {
  it('stores metadata and a fixed deadline without accepting request content', async () => {
    const { client, execute } = fakePrisma();
    const repository = new PostgresDispatchAttemptRepository(client);
    const input: DispatchAttemptStart = {
      requestId: 'req-1',
      organizationId: 'org-1',
      operation: 'writing.task1.grade',
      environment: 'sandbox',
      operationTimeoutMs: 60_000,
    };

    const attemptId = await repository.beginAttempt(input);

    expect(attemptId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(execute).toHaveBeenCalledWith(
      expect.any(String),
      attemptId,
      'req-1',
      'org-1',
      'writing.task1.grade',
      'sandbox',
      60_000,
    );
  });

  it.each(['response_received', 'not_dispatched', 'outcome_unknown'] as const)(
    'records the %s outcome once',
    async (outcome) => {
      const { client, updateMany } = fakePrisma();
      const repository = new PostgresDispatchAttemptRepository(client);

      await repository.recordOutcome('org-1', 'attempt-id', outcome);

      expect(updateMany).toHaveBeenCalledWith({
        where: {
          attemptId: 'attempt-id',
          organizationId: 'org-1',
          outcome: null,
        },
        data: { outcome, settledAt: expect.any(Date) as Date },
      });
    },
  );

  it('counts only potentially sending attempts for the exact operation and environment', async () => {
    const { client, query } = fakePrisma([{ count: 2n }]);
    const repository = new PostgresDispatchAttemptRepository(client);

    await expect(
      repository.getPotentiallySendingCount(
        'speaking.v2.question-grading',
        'sandbox',
      ),
    ).resolves.toBe(2);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("outcome = 'outcome_unknown'"),
      'speaking.v2.question-grading',
      'sandbox',
    );
    // A settled ambiguous attempt no longer counts (#2346): its lifecycle is
    // finished even though the provider outcome stays unknown.
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('settled_at IS NULL'),
      'speaking.v2.question-grading',
      'sandbox',
    );
  });

  it('returns unresolved counts with a bounded fallback for retired operations', async () => {
    const { client, query } = fakePrisma([
      { operation: 'writing.task1.grade', unresolved_count: 2n },
      { operation: 'other', unresolved_count: 3n },
    ]);
    const repository = new PostgresDispatchAttemptRepository(client);

    await expect(repository.getUnresolvedByOperation()).resolves.toEqual([
      { operation: 'writing.task1.grade', count: 2 },
      { operation: 'writing.task2.grade', count: 0 },
      { operation: 'writing.v2.task1.grade', count: 0 },
      { operation: 'writing.v2.task2.grade', count: 0 },
      { operation: 'writing.v2.micro-exercises.create', count: 0 },
      { operation: 'writing.v2.standalone-micro-exercises.create', count: 0 },
      {
        operation: 'writing.v2.practice-sessions.micro-exercises.create',
        count: 0,
      },
      { operation: 'writing.v2.long-writing-exercises.create', count: 0 },
      { operation: 'writing.v2.micro-exercises.grade', count: 0 },
      {
        operation: 'writing.practiceExercises.grades.create',
        count: 0,
      },
      { operation: 'writing.v2.progress-insights.get', count: 0 },
      { operation: 'speaking.grading', count: 0 },
      { operation: 'speaking.grading-json', count: 0 },
      { operation: 'speaking.v2.question-grading', count: 0 },
      { operation: 'speaking.v2.part-grading', count: 0 },
      { operation: 'speaking.v2.test-grading', count: 0 },
      { operation: 'speaking.v2.response-get', count: 0 },
      { operation: 'speaking.v2.part-get', count: 0 },
      { operation: 'speaking.v2.test-get', count: 0 },
      { operation: 'other', count: 3 },
    ]);
    expect(query).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('writing.task1.grade'),
    );
  });

  it('decodes a count with the shared rule: a decimal string passes, a loose number string does not', async () => {
    const accepted = new PostgresDispatchAttemptRepository(
      fakePrisma([{ operation: 'other', unresolved_count: '4' }]).client,
    );
    await expect(accepted.getUnresolvedByOperation()).resolves.toContainEqual({
      operation: 'other',
      count: 4,
    });

    for (const unresolved_count of ['1e3', ' 5 ', '', '-1', '007']) {
      const rejected = new PostgresDispatchAttemptRepository(
        fakePrisma([{ operation: 'other', unresolved_count }]).client,
      );
      await expect(rejected.getUnresolvedByOperation()).rejects.toThrow(
        'dispatch attempt metric row is invalid',
      );
    }
  });

  it('returns zero counts for every operation when no attempt is unresolved', async () => {
    const repository = new PostgresDispatchAttemptRepository(
      fakePrisma().client,
    );

    await expect(repository.getUnresolvedByOperation()).resolves.toEqual(
      OPERATION_IDS.map((operation) => ({ operation, count: 0 })),
    );
  });
});
