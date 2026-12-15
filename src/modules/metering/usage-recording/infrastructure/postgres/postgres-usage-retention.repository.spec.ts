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
        created_at: new Date('2025-02-01T00:00:00.000Z'),
        request_id: 'req_a',
      },
      {
        created_at: new Date('2025-02-28T00:00:00.000Z'),
        request_id: 'req_b',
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
      nextCursor: {
        createdAt: new Date('2025-02-28T00:00:00.000Z'),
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
      createdAt: new Date('2025-01-31T00:00:00.000Z'),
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
        created_at: new Date('2025-02-28T00:00:00.000Z'),
        request_id: 'req_undelivered',
      },
    ]);
    const repository = new PostgresUsageRetentionRepository(client);
    const after = {
      createdAt: new Date('2025-01-31T00:00:00.000Z'),
      requestId: 'req_previous',
    };

    await expect(
      repository.pruneUndeliveredBatch({ batchSize: 1000, after }),
    ).resolves.toEqual({
      deleted: 1,
      nextCursor: {
        createdAt: new Date('2025-02-28T00:00:00.000Z'),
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
