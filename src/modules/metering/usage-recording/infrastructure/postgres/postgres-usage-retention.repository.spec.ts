import type {
  UsageRetentionBatchRequest,
  UsageRetentionPort,
} from '@/modules/metering/usage-recording/application/retention/usage-retention';
import type { Prisma, PrismaClient } from '@prisma-client/client';
import { PostgresUsageRetentionRepository } from './postgres-usage-retention.repository';

function fakePrisma(rows: readonly unknown[] = []) {
  const query = jest.fn().mockResolvedValue(rows);
  const transaction = {
    $queryRawUnsafe: query,
  } as unknown as Prisma.TransactionClient;
  const runTransaction = jest.fn(
    async (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
      callback(transaction),
  );
  const client = {
    $queryRawUnsafe: query,
    $transaction: runTransaction,
  } as unknown as PrismaClient;
  return { client, query, runTransaction, transaction };
}

describe('PostgresUsageRetentionRepository', () => {
  it('calls the append-only prune function with batch and cursor in a transaction, never the cutoff', async () => {
    const { client, query, runTransaction } = fakePrisma([
      {
        created_at: '2025-02-28T00:00:00.123456Z',
        request_id: 'req_b',
        deleted: 2,
        dispatch_attempts_deleted: 1,
        advanced: true,
      },
    ]);
    const repository: UsageRetentionPort = new PostgresUsageRetentionRepository(
      client,
    );
    const request: UsageRetentionBatchRequest = {
      batchSize: 1000,
    };

    await expect(repository.pruneBatch(request)).resolves.toEqual({
      deleted: 2,
      dispatchAttemptsDeleted: 1,
      nextCursor: {
        createdAt: '2025-02-28T00:00:00.123456Z',
        requestId: 'req_b',
      },
    });
    expect(runTransaction.mock.calls).toHaveLength(1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('prune_expired_usage_records'),
      1000,
      null,
      null,
    );
  });

  it('passes the previous cursor to the next keyset batch', async () => {
    const { client, query } = fakePrisma();
    const repository = new PostgresUsageRetentionRepository(client);
    const after = {
      createdAt: '2025-01-31T00:00:00.000001Z',
      requestId: 'req_previous',
    };

    await repository.pruneBatch({
      batchSize: 1000,
      after,
    });

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('prune_expired_usage_records'),
      1000,
      after.createdAt,
      after.requestId,
    );
  });

  it('fails inside the transaction when the batch did not move forward', async () => {
    const { client, runTransaction } = fakePrisma([
      {
        created_at: '2025-01-31T00:00:00.000001Z',
        request_id: 'req_previous',
        deleted: 1,
        advanced: false,
      },
    ]);

    await expect(
      new PostgresUsageRetentionRepository(client).pruneBatch({
        batchSize: 1000,
        after: {
          createdAt: '2025-01-31T00:00:00.000001Z',
          requestId: 'req_previous',
        },
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    // The transaction callback itself rejects, which rolls the deletes back.
    await expect(runTransaction.mock.results[0]?.value).rejects.toBeDefined();
  });

  it('prunes dispatch evidence in bounded strict-cutoff batches', async () => {
    const { client, query } = fakePrisma([{ attempt_id: 'expired-attempt' }]);
    const repository = new PostgresUsageRetentionRepository(client);
    const cutoff = new Date('2025-03-01T00:00:00.000Z');

    await expect(repository.pruneDispatchAttempts(cutoff, 1000)).resolves.toBe(
      1,
    );

    expect(query).toHaveBeenCalledWith(expect.any(String), cutoff, 1000);
  });

  it('prunes undelivered responses through their append-only function with the cursor', async () => {
    const { client, query, runTransaction } = fakePrisma([
      {
        created_at: '2025-02-28T00:00:00.123456Z',
        request_id: 'req_undelivered',
        deleted: 1,
        advanced: true,
      },
    ]);
    const repository = new PostgresUsageRetentionRepository(client);
    const after = {
      createdAt: '2025-01-31T00:00:00.000001Z',
      requestId: 'req_previous',
    };

    await expect(
      repository.pruneUndeliveredBatch({ batchSize: 1000, after }),
    ).resolves.toEqual({
      deleted: 1,
      nextCursor: {
        createdAt: '2025-02-28T00:00:00.123456Z',
        requestId: 'req_undelivered',
      },
    });
    expect(runTransaction.mock.calls).toHaveLength(1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('prune_expired_undelivered_responses'),
      1000,
      after.createdAt,
      after.requestId,
    );
  });

  it('counts both retention tables without deleting rows', async () => {
    const { client, query } = fakePrisma([
      {
        usage_records: '4',
        dispatch_attempts: '2',
        undelivered_responses: '3',
      },
    ]);
    const repository = new PostgresUsageRetentionRepository(client);
    const cutoff = new Date('2025-03-01T00:00:00.000Z');

    await expect(repository.previewPrune(cutoff)).resolves.toEqual({
      usageRecords: 4,
      dispatchAttempts: 2,
      undeliveredResponses: 3,
    });

    expect(query).toHaveBeenCalledWith(expect.any(String), cutoff);
  });
});
